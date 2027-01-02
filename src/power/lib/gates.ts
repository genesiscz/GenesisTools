import { accountLimits } from "@app/ai/power";
import { bazarWatch } from "@app/bazar/power";
import { publishedNotes } from "@app/dev-dashboard/power";
import { growthSnapshot, sizeIndex } from "@app/du/power";
import { watchedWorktrees } from "@app/git/power";
import { morningBrief, pullRequestNotices, turnEnded, voiceMemos } from "@app/hub/power";
import { duplicateCache, duplicateSearch, transcriptCompression } from "@app/macos/power";
import { poolLook } from "@app/pool/power";
import { oldDecisions } from "@app/question/power";
import { idleServers } from "@app/services/power";
import { wakeServer } from "@app/wakeup/power";
import { workTriggers } from "@app/work/power";
import { definePowerGate, type PowerGateName } from "@genesiscz/utils/power/define";

/** The disk clean-ups and the monitors, which register their tasks from their own repositories. */
const OUTSIDE: readonly PowerGateName[] = [
    ...(["daemon.disk-build-purge", "job.build-purge"] as const).map((id) =>
        definePowerGate(id, {
            title: "Build folder clean-up",
            explain: "Deletes build folders that can be made again, when they are above their limit.",
        })
    ),
    ...(["daemon.disk-cold-compress", "daemon.disk-cold-compress-grok", "job.cold-compress"] as const).map((id) =>
        definePowerGate(id, {
            title: "Transcript compression",
            explain: "Stores old transcripts of agents compressed. Nothing is lost.",
        })
    ),
    definePowerGate("job.docker-prune", {
        title: "Docker clean-up",
        explain: "Removes old stopped containers, unused images and the build cache. Volumes stay.",
    }),
    definePowerGate("daemon.disk-app-updaters", {
        title: "App update clean-up",
        explain: "Moves the downloads of old app updates aside.",
    }),
    definePowerGate("daemon.tool-results-prune", {
        title: "Tool output clean-up",
        explain: "Deletes the saved output of agent tools after 30 days.",
    }),
    definePowerGate("daemon.appium-wda-reap", {
        title: "Idle test runners",
        explain: "Ends the iPhone test runners that nobody used for two hours.",
    }),
    definePowerGate("daemon.watchman-reset", {
        title: "File watcher restart",
        explain: "Restarts watchman each day, so that the folders it watches do not pile up.",
    }),
    definePowerGate("job.infra-watch", {
        title: "Server monitors",
        explain: "Checks the monitors of your servers and writes to your inbox when one gets worse.",
    }),
];

/**
 * The name of each piece of background work. A tool names its own in `src/<tool>/power.ts`; one without a name is
 * shown by its id. Two gates with one title are one piece of work that two doors can start.
 */
export const GATE_NAMES: readonly PowerGateName[] = [
    accountLimits,
    bazarWatch,
    duplicateCache,
    duplicateSearch,
    growthSnapshot,
    idleServers,
    morningBrief,
    oldDecisions,
    poolLook,
    publishedNotes,
    pullRequestNotices,
    sizeIndex,
    transcriptCompression,
    turnEnded,
    voiceMemos,
    wakeServer,
    watchedWorktrees,
    workTriggers,
    ...OUTSIDE,
    definePowerGate("daemon.power-sample", {
        title: "Battery samples",
        explain: "Notes the battery and the watts for the charts.",
    }),
];

const titles = new Map<string, string>(GATE_NAMES.map((name) => [name.id, name.title]));

/** "Published notes"; the id itself for work that nobody named. */
export function gateTitle(id: string): string {
    return titles.get(id) ?? id;
}
