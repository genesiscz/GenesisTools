import { definePowerGate } from "@genesiscz/utils/power/define";

export const workTriggers = definePowerGate("daemon.work-triggers", {
    title: "Work triggers",
    explain: "Looks if something happened that a work item waits for.",
});
