import { homedir } from "node:os";
import type { AccountKey } from "@genesiscz/utils/ai/usage/contract";
import { loadSpendAccountsContext } from "@genesiscz/utils/ai/usage/spend/accounts-context";
import { loadPricing } from "@genesiscz/utils/ai/usage/spend/config";
import { AGENT_IDS, type AgentId } from "@genesiscz/utils/ai/usage/spend/drivers";
import { collectSeriesEvents } from "@genesiscz/utils/ai/usage/spend/events-cache";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage/storage";
import { loadSessionAccountLookup } from "./session-account";
import { type AttributedEvent, attributeEvents } from "./spend-share";

export * from "./bar";
export * from "./session-account";
export * from "./spend-share";
export * from "./spikes";

/**
 * Every spend event since `from`, each with its session and account (design 2026-11-01, step U9). It reads the
 * ai-spend event store, which keeps 90 days, and the pin journal, both read-only: the usage doors that call it are
 * diagnostics, so a transcript that grew is parsed for this answer and the store is left to `tools ai-spend`, whose
 * reports pass `keep`.
 */
export async function loadAttributedSpend(input: {
    from: Date;
    now: Date;
    /** Events from this time on are left out; omitted reads until now. */
    to?: Date;
    directory: readonly AccountKey[];
    /** Only the transcripts these agents wrote (`--harness`); omitted reads every agent. */
    sources?: readonly AgentId[];
    /** Only these lead sessions; omitted reads every one. */
    sessions?: ReadonlySet<string>;
    /** Say each event's tokens by kind too. */
    withSplit?: boolean;
    /** Keep what this read finds in the store, so the next one does not parse it again. */
    keep?: boolean;
}): Promise<AttributedEvent[]> {
    const storage = new Storage("ai-spend");
    const pricing = await loadPricing(storage);
    // A diagnostic door: the config is read through its read-only view, never migrated.
    const context = await loadSpendAccountsContext({ readOnly: true });
    const events = collectSeriesEvents({
        storage,
        pricing,
        home: homedir(),
        sources: input.sources ?? AGENT_IDS,
        minMtimeMs: input.from.getTime(),
        ...(input.to === undefined ? {} : { maxTimeMs: input.to.getTime() }),
        accounts: context.accounts,
        now: input.now,
        withFile: true,
        withSplit: input.withSplit,
        ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
        readOnly: !input.keep,
    });
    const lookup = await loadSessionAccountLookup(input.directory);
    const attributed = attributeEvents(events, lookup);

    logger.debug(
        { from: input.from.toISOString(), events: events.length, pins: lookup.pins.size },
        "[ai-usage] spend attributed to sessions and accounts"
    );

    return attributed;
}
