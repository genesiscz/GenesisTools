import type { AgentsTree } from "@app/hub/lib/agents/types";
import { currentWidgetRoster } from "@app/hub/lib/widget/roster-cache";
import type { AgentSessionRow } from "../agent-session-rows";
import type { WatchOrigin, WatchSourcePreference } from "./types";

export interface WatchSource {
    origin: WatchOrigin;
    rows: AgentSessionRow[];
    tree: AgentsTree;
}

/**
 * The sessions and their agent trees, from the roster every GenesisTools surface shares (`currentWidgetRoster`): the
 * running widget watch's published roster, else the widget's own cold read.
 */
export async function readWatchSource({
    prefer = "auto",
}: {
    prefer?: WatchSourcePreference;
} = {}): Promise<WatchSource> {
    const found = await currentWidgetRoster({ prefer });

    if (!found) {
        throw new Error("No fresh widget roster: the GenesisTools widget watch does not run (try --source auto)");
    }

    return { origin: found.origin, rows: found.roster.rows, tree: found.roster.agents };
}
