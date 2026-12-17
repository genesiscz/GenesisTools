import { laneRunner, offEventLoop } from "../door-runner";
import { agentsCountsDoor, agentsMailDoor, agentsTreeDoor, subagentsDoor } from "./agents";
import { agentsToolChangesDoor, agentsTurnChangesDoor } from "./changes";
import {
    forecastDoor,
    inboxDoor,
    procsDoor,
    proposalListDoor,
    repoDoor,
    stuckDoor,
    usageSessionsDoor,
} from "./frequent";
import { navConfigureDoor, navListDoor, navRecordDoor } from "./nav";
import { prShowDoor } from "./prs";
import { sessionHostDescribeDoor, sessionHostFocusDoor } from "./session-host";
import { sessionsActiveDoor, sessionsWatchDoor } from "./sessions";
import { transcriptFetchDoor, transcriptLiveDoor } from "./transcript";
import type { Door } from "./types";
import { widgetCallDoor, widgetContextDoor, widgetTasksListDoor } from "./widget";

/**
 * Every door the resident server answers. Each one calls the same lib function as its CLI command.
 * Never add a door that is TCC-gated, interactive, spends a credential, starts a long-lived child, or
 * changes process-wide state (plan: .claude/plans/2026-10-01-ResidentGtServer.md, "Doors"). A door that
 * writes durable state is allowed only when the write is idempotent (keyed or set, never appended): a
 * dropped connection sends the same argv to the process, which must then write the same thing again
 * (`hub nav record`, `hub nav configure`, the state actions of `hub widget call`).
 *
 * A door whose first ask of a large session holds the event loop goes through `offEventLoop`: its work then runs on
 * the door worker, and the other doors keep answering (`bun scripts/benchmarks/hub/big-session.ts` measures each).
 */
export const HUB_SERVER_DOORS: readonly Door[] = [
    transcriptFetchDoor,
    transcriptLiveDoor,
    agentsCountsDoor,
    agentsMailDoor,
    offEventLoop(agentsTreeDoor, () => laneRunner("agents")),
    offEventLoop(subagentsDoor),
    offEventLoop(agentsToolChangesDoor),
    offEventLoop(agentsTurnChangesDoor),
    forecastDoor,
    offEventLoop(procsDoor, () => laneRunner("agents")),
    stuckDoor,
    inboxDoor,
    repoDoor,
    usageSessionsDoor,
    sessionHostDescribeDoor,
    sessionHostFocusDoor,
    offEventLoop(sessionsActiveDoor, () => laneRunner("agents")),
    sessionsWatchDoor,
    navListDoor,
    navRecordDoor,
    navConfigureDoor,
    widgetCallDoor,
    widgetContextDoor,
    widgetTasksListDoor,
    proposalListDoor,
    prShowDoor,
];
