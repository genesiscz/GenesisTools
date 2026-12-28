import { basename } from "node:path";

/**
 * No scan has looked at the clip yet. In a terminal the message names the command. The service never shows it: it starts
 * the scan by itself (service/scan-first.ts).
 */
export class NotScanned extends Error {
    constructor(movie: string) {
        super(`${basename(movie)} was not scanned yet. Run: tools clips scan ${movie}`);
    }
}
