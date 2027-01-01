import { logger } from "@genesiscz/utils/logger";
import { countDueViews } from "./publishers/view-counts";
import { readMacNow } from "./service/mac-now";
import { launchClipsService } from "./service/service";
import type { TickDeps } from "./tick";
import { armTick, disarmTick } from "./tick-task";
import { LIVE_SITES } from "./watch-look";

/** The clock of the tool itself: the sites, this Mac, the service and the task of tools daemon. */
export const LIVE_TICK: TickDeps = {
    sites: LIVE_SITES,
    mac: () => readMacNow(),
    start: async () => (await launchClipsService()).status !== "failed",
    arm: armTick,
    disarm: disarmTick,
    views: async (signal) => {
        await countDueViews({ signal }).catch((error) => logger.warn({ error }, "[clips] the views were not counted"));
    },
};
