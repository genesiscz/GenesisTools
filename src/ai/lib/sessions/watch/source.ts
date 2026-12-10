import type { AgentsTree } from "@app/hub/lib/agents/types";
import { logger } from "@genesiscz/utils/logger";
import type { AgentSessionRow } from "../agent-session-rows";
import type { WatchOrigin, WatchSourcePreference } from "./types";

const log = logger.child({ component: "ai:sessions-watch" });

export interface WatchSource {
    origin: WatchOrigin;
    rows: AgentSessionRow[];
    tree: AgentsTree;
}

/**
 * The sessions and their agent trees. The resident widget watch already follows every transcript and rewrites its
 * roster cache on each change (at least every 55 s), so a fresh cache is read first: it costs about 3 ms. When no
 * widget watch runs (or its cache is older than 90 s), this process lists the sessions itself.
 */
export async function readWatchSource({
    hours,
    prefer = "auto",
}: {
    hours: number;
    prefer?: WatchSourcePreference;
}): Promise<WatchSource> {
    if (prefer !== "scan") {
        const { readWidgetRosterCache } = await import("@app/hub/lib/widget/roster-cache");
        const roster = await readWidgetRosterCache({}).catch((err: unknown) => {
            log.debug({ err }, "widget roster cache unreadable");
            return undefined;
        });

        if (roster) {
            return { origin: "widget-roster", rows: roster.rows, tree: roster.agents };
        }

        log.debug({ prefer }, "no fresh widget roster; scanning the sessions");
    }

    return scanWatchSource(hours);
}

export async function scanWatchSource(hours: number): Promise<WatchSource> {
    const [{ listAgentSessionRows }, { hubAgents }] = await Promise.all([
        import("../agent-session-rows"),
        import("@app/hub/lib/agents/index"),
    ]);
    const [rows, tree] = await Promise.all([listAgentSessionRows({ hours }), hubAgents({ hours, limit: 200 })]);
    log.debug({ hours, rows: rows.length, parents: tree.parents.length }, "sessions scanned");
    return { origin: "scan", rows, tree };
}
