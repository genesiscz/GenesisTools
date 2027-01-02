import { definePowerGate } from "@genesiscz/utils/power/define";

export const accountLimits = definePowerGate("daemon.ai-usage-poll", {
    title: "AI account limits",
    explain:
        "Asks Claude, OpenAI and the others how much of your 5-hour and weekly limits is used. The widget and the " +
        "usage page show it.",
});
