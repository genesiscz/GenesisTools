import { definePowerGate } from "@genesiscz/utils/power/define";

export const duplicateSearch = definePowerGate("daemon.macos-clones-scan", {
    title: "Duplicate file search",
    explain: "Looks at night for equal files that could share their space. It changes nothing.",
});

export const duplicateCache = definePowerGate("daemon.macos-clones-cache-prune", {
    title: "Duplicate search clean-up",
    explain: "Removes files that are gone from the memory of the duplicate file search.",
});

export const transcriptCompression = definePowerGate("daemon.du-cold-compress", {
    title: "Transcript compression",
    explain: "Stores old transcripts of agents compressed. Nothing is lost.",
});
