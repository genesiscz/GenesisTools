import { definePowerGate } from "@genesiscz/utils/power/define";

export const oldDecisions = definePowerGate("daemon.question-stale-decisions", {
    title: "Old decisions",
    explain: "Tells you about a decision that an agent has waited for too long.",
});
