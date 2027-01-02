import { definePowerGate } from "@genesiscz/utils/power/define";

export const growthSnapshot = definePowerGate("daemon.du-growth-snapshot", {
    title: "Disk growth",
    explain: "Notes how large each folder is, so you can see what grew.",
});

export const sizeIndex = definePowerGate("daemon.du-index-refresh", {
    title: "Folder size index",
    explain: "Builds the index of folder sizes anew each night.",
});
