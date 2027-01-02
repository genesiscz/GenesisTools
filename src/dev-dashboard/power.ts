import { definePowerGate } from "@genesiscz/utils/power/define";

export const publishedNotes = definePowerGate("daemon.share-md-auto-sync", {
    title: "Published notes",
    explain: "Sends a note that you published to its web copy after you edited it.",
});
