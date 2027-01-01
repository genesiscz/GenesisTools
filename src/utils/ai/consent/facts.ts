/** What the question about an AI account and the log of the AI runs say about one piece of work, in the same words. */
import { harnessDrivers } from "@genesiscz/utils/ai/providers/harness-index";
import type { UsageTag } from "../usage/types";
import type { ConsentAsk, Sends, StartedBy } from "./types";

export function startedByWords(by: StartedBy): string {
    switch (by.kind) {
        case "page":
            return `You, in ${by.page}`;
        case "command":
            return `You, with the command ${by.command}`;
        case "schedule":
            return `The task ${by.task} of this Mac${by.every === null ? "" : `, every ${by.every}`}`;
        case "agent": {
            const label = harnessDrivers().find(({ id }) => id === by.harness)?.identity.label ?? by.harness;
            const session = by.title === null ? `An agent session of ${label}` : `The ${label} session "${by.title}"`;
            return `${session}, with ${by.command}`;
        }
    }
}

/** "3 notes, 2 mails, 1 meeting"; null when there is nothing to count. */
export function sourcesWords(sources: Sends["sources"]): string | null {
    const words = sources
        .filter(({ count }) => count > 0)
        .map(({ count, one, many }) => `${count} ${count === 1 ? one : many}`);
    return words.length === 0 ? null : words.join(", ");
}

/** The tag that each call of the run carries into the usage log. */
export function usageTagOf(ask: Pick<ConsentAsk, "use" | "purpose" | "startedBy" | "sends">, run: string): UsageTag {
    const reads = sourcesWords(ask.sends.sources);
    return {
        use: ask.use.use,
        run,
        about: ask.purpose,
        startedBy: startedByWords(ask.startedBy),
        ...(reads === null ? {} : { reads }),
    };
}
