import { definePowerGate } from "@genesiscz/utils/power/define";

export const watchedWorktrees = definePowerGate("daemon.git-fsmonitor-record", {
    title: "Watched worktrees",
    explain: "Notes which worktrees git watches, so that they can be cleaned up later.",
});
