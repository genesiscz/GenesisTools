import { basename } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";

/**
 * No scan has looked at the clip yet. In a terminal the message names the command. The service never shows it: it starts
 * the scan by itself (service/scan-first.ts).
 */
export class NotScanned extends Error {
    constructor(movie: string) {
        super(`${basename(movie)} was not scanned yet. Run: ${toolCommand("clips scan")} ${movie}`);
    }
}
