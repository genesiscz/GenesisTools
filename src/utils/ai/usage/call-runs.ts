/** The calls of the log as runs: what a tool did in one go for one purpose. */
import { SafeJSON } from "@genesiscz/utils/json";
import type { UsageEvent } from "./types";

export interface CallRun {
    id: string;
    app: string;
    /** null: the tool did not say what the calls were for. */
    use: string | null;
    about: string;
    /** The work items it was for. */
    items: string[];
    /** Who started it and what the model read, in words; null in a row from before the tools said so. */
    startedBy: string | null;
    reads: string | null;
    /** Oldest first, never empty. */
    events: UsageEvent[];
}

/** Calls that name no run are one run while each comes this soon after the one before it. */
export const SAME_RUN_MS = 5 * 60_000;

const textOf = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function itemsOf(event: UsageEvent): string[] {
    const items = event.meta?.items;
    return Array.isArray(items) ? items.filter((item) => typeof item === "string") : [];
}

/** Each part is encoded, so two groups of calls never get one id. */
const idOf = (parts: readonly string[]) => parts.map(encodeURIComponent).join(":");

/** `events` oldest first, as `queryUsage` gives them. The rows of the limit poller are no calls and are left out. */
export function callRuns(events: readonly UsageEvent[]): CallRun[] {
    const runs: CallRun[] = [];
    const open = new Map<string, CallRun>();

    for (const event of events) {
        if (event.meta?.kind === "bucket-snapshot") {
            continue;
        }

        const use = textOf(event.meta?.use);
        const named = textOf(event.meta?.run);
        const key = SafeJSON.stringify(
            named === null ? [event.app, use, event.provider, event.accountId] : [event.app, use, named, "run"]
        );
        const known = open.get(key);
        const last = known?.events.at(-1);
        const goesOn =
            last !== undefined && (named !== null || Date.parse(event.at) - Date.parse(last.at) <= SAME_RUN_MS);

        if (known !== undefined && goesOn) {
            known.events.push(event);
            known.items = [...new Set([...known.items, ...itemsOf(event)])];
            continue;
        }

        const run: CallRun = {
            id: idOf(
                named === null
                    ? [event.app, use ?? "", event.provider, event.accountId, event.at]
                    : [event.app, use ?? "", named]
            ),
            app: event.app,
            use,
            about: textOf(event.meta?.about) ?? "",
            items: itemsOf(event),
            startedBy: textOf(event.meta?.startedBy),
            reads: textOf(event.meta?.reads),
            events: [event],
        };
        open.set(key, run);
        runs.push(run);
    }

    return runs;
}
