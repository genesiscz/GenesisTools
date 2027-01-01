import { statfsSync } from "node:fs";
import { readExistingAncestorSync } from "./existing-ancestor";

/** What is free on the disk of this path. The path itself does not have to be there yet. */
export function freeBytes(path: string): number {
    const { value: stats } = readExistingAncestorSync(path, statfsSync);
    return Number(stats.bavail) * Number(stats.bsize);
}
