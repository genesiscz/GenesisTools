import { type AgentInstructions, AgentInstructionsError } from "@genesiscz/utils/ai/agent-instructions";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import {
    DEFAULT_REPLIES,
    deepCost,
    driverStatuses,
    parseXRef,
    type XDeepCost,
    type XDriver,
    XStore,
} from "@genesiscz/utils/x";
import { driverRow } from "./status";

function costLines({ driver, requests, left, limit, until }: XDeepCost, posts: number): string[] {
    const again = until === null ? "" : `, and the count starts again at ${formatLocalDateTimeStamp(until)}`;
    const lines = [
        `This deep read of ${posts} ${posts === 1 ? "post" : "posts"} takes up to ${requests} of the ${left} free requests that the driver "${driver}" has left.`,
        `There are ${limit.requests} per ${limit.windowMs / 60_000} minutes for every read on this computer${again}.`,
        "Each request brings about one to three more replies.",
    ];

    if (left < requests) {
        lines.push(
            left === 0
                ? "None is left now, so it would bring nothing before that time."
                : `That is more than what is left, so it would stop early, and every other "${driver}" read would wait.`
        );
    }

    return lines;
}

/**
 * What to tell before a deep read, or null when the read costs nothing extra. It sends no request and changes nothing:
 * the numbers are the ceiling that the drivers keep, and what the shared store counted.
 */
export async function deepWarning({
    drivers,
    store,
    refs,
    replies = DEFAULT_REPLIES,
    account = true,
    now = Date.now(),
}: {
    drivers: Record<string, XDriver>;
    store: XStore;
    refs: string[];
    replies?: number;
    account?: boolean;
    now?: number;
}): Promise<AgentInstructions | null> {
    const posts = new Set(refs.flatMap((ref) => parseXRef(ref)?.id ?? [])).size;
    const costs = deepCost(drivers, store, { posts, replies, now });

    if (costs.length === 0) {
        return null;
    }

    const rows = (await driverStatuses(drivers, store, now)).map(driverRow);
    const better = rows
        .filter((row) => row.gives === "all-replies" && row.ready && (account || row.access === "anonymous"))
        .map((row) => row.driver);

    return {
        severity: "warning",
        stop: true,
        text: [
            "Nothing was sent to X.",
            ...costs.flatMap((cost) => costLines(cost, posts)),
            ...(better.length > 0
                ? [
                      `Ready now and able to read every reply without this cost: ${better.join(", ")}. The same read without "deep" uses them, so try that first.`,
                  ]
                : []),
            'To go on, send the same read again with "confirm" (--confirm in a shell, confirm: true in a tool call).',
        ].join("\n"),
    };
}

/** Stops a deep read that nobody agreed to. */
export async function askBeforeDeep(options: {
    drivers: Record<string, XDriver>;
    refs: string[];
    replies?: number;
    account?: boolean;
}): Promise<void> {
    const store = XStore.snapshot();

    try {
        const warning = await deepWarning({ ...options, store });

        if (warning) {
            throw new AgentInstructionsError(warning);
        }
    } finally {
        store.close();
    }
}
