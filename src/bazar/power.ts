import { definePowerGate } from "@genesiscz/utils/power/define";

export const bazarWatch = definePowerGate("daemon.bazar:run", {
    title: "Bazar watch",
    explain: "Reads the sources of the bazar tool, records what changed and tells you about it.",
});
