import { definePowerGate } from "@genesiscz/utils/power/define";

export const pullRequestNotices = definePowerGate("daemon.hub-pr-notify", {
    title: "Pull request notices",
    explain: "Looks at the pull requests you watch and shows a notification when one changes.",
});

export const morningBrief = definePowerGate("daemon.hub-morning-brief", {
    title: "Morning brief",
    explain: "Writes the morning brief for the phone.",
});

export const voiceMemos = definePowerGate("daemon.hub-memo-scan", {
    title: "Voice memos",
    explain: "Turns a new voice memo into todos, a note and a task for an agent.",
});

export const turnEnded = definePowerGate("daemon.hub-ping-when-done", {
    title: "Agent is done",
    explain: "Sends a message to the phone when an agent that you watch ends its turn.",
});
