import { definePowerGate } from "@genesiscz/utils/power/define";

export const poolLook = definePowerGate("daemon.pool-look", {
    title: "How the Mac feels",
    explain: "Measures each minute how fast the Mac answers and which agent jobs keep it busy.",
});
