import { definePowerGate } from "@genesiscz/utils/power/define";

export const idleServers = definePowerGate("daemon.services-idle-reap", {
    title: "Idle servers",
    explain: "Stops the servers of GenesisTools that nobody used for a while. They start again when you open them.",
});
