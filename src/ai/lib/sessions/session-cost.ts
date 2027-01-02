import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { callCostUsd, coldRebuildUsd } from "@genesiscz/utils/agent-sessions/analysis/cost";
import type { CallCursor, SessionCall } from "@genesiscz/utils/agent-sessions/analysis-types";
import { resolveHistoryProvider } from "@genesiscz/utils/agent-sessions/provider";
import { STATIC_CATALOG } from "@genesiscz/utils/ai/catalog/static";
import { aiDataDir } from "@genesiscz/utils/ai/config/paths";
import { concurrentMap } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { AgentSessionRow } from "./agent-session-rows";

/** The live session meter's numbers (design 2026-11-01, step U11, proposal 11). Each is null when no rate is known. */
export interface SessionCostFields {
    /** List-price dollars of the session's calls so far. */
    spentUsd: number | null;
    /** Dollars of its calls in the last hour. */
    usdPerHour: number | null;
    /** The extra price of the next prompt if the cache expires first: the context written again instead of read. */
    coldRebuildUsd: number | null;
}

const HOUR_MS = 3_600_000;
const NO_COST: SessionCostFields = { spentUsd: null, usdPerHour: null, coldRebuildUsd: null };

interface PricedCall {
    id: string;
    t: string;
    usd: number | null;
    model: string;
    /** Input, cache reads and cache writes: the context the call was sent with. */
    context: number;
    serviceTier?: string;
}

/** What one transcript has cost up to `cursor`. */
interface TranscriptCost {
    cursor: CallCursor;
    /** Sum and count of the priced calls that left `recent`. */
    settledUsd: number;
    settledPriced: number;
    /** Oldest first: every call of the last hour, and at least the last RECENT_CALLS, which a later row can still change. */
    recent: PricedCall[];
    askedAt: number;
}

/**
 * The costs of the transcripts a poller asks for. Genesis asks every 35 seconds, and the transcripts of one day held
 * 5.6 GB (2026-12-30), so an ask reads only what was written since the last one.
 */
interface CostStore {
    version: number;
    /** Digest of the price catalog the dollars were counted with: another catalog counts them again. */
    catalog: string;
    transcripts: Record<string, TranscriptCost>;
}

const STORE_VERSION = 1;
/** Rows of one response stand next to each other in a transcript; the spend monitor uses the same number. */
const RECENT_CALLS = 50;
const KEEP_UNASKED_MS = 48 * HOUR_MS;

export function sessionCostStorePath(): string {
    return aiDataDir("usage-session-cost.json");
}

async function readStore(path: string): Promise<CostStore> {
    const catalog = createHash("sha256").update(SafeJSON.stringify(STATIC_CATALOG)).digest("hex").slice(0, 16);
    const empty: CostStore = { version: STORE_VERSION, catalog, transcripts: {} };

    try {
        const stored = Bun.file(path);

        if (!(await stored.exists())) {
            return empty;
        }

        const parsed: CostStore = SafeJSON.parse(await stored.text(), { strict: true });
        return parsed.version === STORE_VERSION && parsed.catalog === catalog && parsed.transcripts ? parsed : empty;
    } catch (err) {
        logger.debug({ err, path }, "[ai-usage] session cost store unreadable; the transcripts are read again");
        return empty;
    }
}

function pricedCall(call: SessionCall, agent: AgentSessionRow["provider"]): PricedCall {
    return {
        id: call.id,
        t: call.t,
        usd: callCostUsd(call, { agent }),
        model: call.model,
        context: call.input + call.cacheRead + call.cacheWrite,
        ...(call.serviceTier === undefined ? {} : { serviceTier: call.serviceTier }),
    };
}

function addCalls(cost: TranscriptCost, calls: readonly PricedCall[], now: number, unnamedFrom?: string): void {
    const at = new Map(cost.recent.map((call, index) => [call.id, index]));

    for (const call of calls) {
        const known = at.get(call.id);

        if (known === undefined) {
            at.set(call.id, cost.recent.length);
            cost.recent.push(call);
        } else {
            cost.recent[known] = { ...call, t: cost.recent[known].t };
        }
    }

    const lastHour = cost.recent.findIndex((call) => Date.parse(call.t) >= now - HOUR_MS);
    // The calls from it on come again: a settled one would count twice.
    const repeated = cost.recent.findIndex((call) => call.id === unnamedFrom);
    const keepFrom = Math.max(
        0,
        Math.min(
            lastHour === -1 ? cost.recent.length : lastHour,
            cost.recent.length - RECENT_CALLS,
            repeated === -1 ? cost.recent.length : repeated
        )
    );

    for (const { usd } of cost.recent.splice(0, keepFrom)) {
        if (usd !== null) {
            cost.settledUsd += usd;
            cost.settledPriced += 1;
        }
    }
}

function costFields(cost: TranscriptCost, row: AgentSessionRow, now: number): SessionCostFields {
    let spent = cost.settledUsd;
    let priced = cost.settledPriced;
    let lastHour = 0;

    for (const { usd, t } of cost.recent) {
        if (usd === null) {
            continue;
        }

        priced += 1;
        spent += usd;

        if (Date.parse(t) >= now - HOUR_MS) {
            lastHour += usd;
        }
    }

    const last = cost.recent.at(-1);
    const context = row.contextTokens ?? last?.context ?? 0;

    return {
        spentUsd: priced > 0 ? spent : null,
        usdPerHour: priced > 0 ? lastHour : null,
        coldRebuildUsd:
            last && context > 0
                ? coldRebuildUsd({
                      model: last.model,
                      contextTokens: context,
                      oneHour: (row.cacheLifetimeSec ?? 0) >= 3600,
                      at: new Date(now),
                      serviceTier: last.serviceTier,
                      pricing: { agent: row.provider },
                  })
                : null,
    };
}

/**
 * The rows with their cost fields, for `tools ai usage sessions --cost`. A transcript is read through its reader's
 * `analysis.appendedCalls`, from where the last ask stopped; a row whose transcript cannot be read keeps null fields.
 */
export async function withSessionCost(
    rows: readonly AgentSessionRow[],
    {
        now = Date.now(),
        cacheWrite = true,
        path = sessionCostStorePath(),
    }: { now?: number; cacheWrite?: boolean; path?: string } = {}
): Promise<Array<AgentSessionRow & SessionCostFields>> {
    const store = await readStore(path);
    let changed = false;

    const costs = await concurrentMap({
        items: [...rows],
        fn: async (row) => {
            const known = store.transcripts[row.filePath];
            const { appendedCalls } = resolveHistoryProvider(row.provider).reader.analysis;
            const answer = await appendedCalls(row.filePath, known?.cursor);

            if (!answer.supported) {
                return NO_COST;
            }

            const cost: TranscriptCost =
                known && !answer.restarted
                    ? known
                    : { cursor: answer.cursor, settledUsd: 0, settledPriced: 0, recent: [], askedAt: now };
            addCalls(
                cost,
                answer.calls.map((call) => pricedCall(call, row.provider)),
                now,
                answer.unnamedFrom
            );
            changed ||=
                cost !== known ||
                cost.cursor.offset !== answer.cursor.offset ||
                cost.cursor.generation !== answer.cursor.generation ||
                now - cost.askedAt > HOUR_MS;
            cost.cursor = answer.cursor;
            cost.askedAt = now;
            store.transcripts[row.filePath] = cost;
            return costFields(cost, row, now);
        },
        concurrency: 4,
        onError: (row, err) => logger.debug({ err, file: row.filePath }, "[ai-usage] session cost unreadable"),
    });

    if (cacheWrite && changed) {
        const transcripts = Object.fromEntries(
            Object.entries(store.transcripts).filter(([, cost]) => now - cost.askedAt <= KEEP_UNASKED_MS)
        );

        try {
            await mkdir(dirname(path), { recursive: true });
            atomicWriteFileSync(path, SafeJSON.stringify({ ...store, transcripts }));
        } catch (err) {
            logger.debug({ err, path }, "[ai-usage] session cost store not written; the next ask reads more");
        }
    }

    return rows.map((row) => ({ ...row, ...(costs.get(row) ?? NO_COST) }));
}
