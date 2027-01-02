import { definePowerGate } from "@genesiscz/utils/power/define";

export const wakeServer = definePowerGate("daemon.wakeup-server", {
    title: "Wake server",
    explain: "Answers a request from the network to wake another computer.",
});
