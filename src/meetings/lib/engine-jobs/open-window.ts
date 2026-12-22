import { readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { isProcessAliveSince } from "@genesiscz/utils/process-identity";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { meetingsServiceDir } from "../service/launch";

const { log } = logger.scoped("meetings-engine-jobs");

function markFile(dir: string): string {
    return join(dir, "window-open.pid");
}

/**
 * Says whether a Meetings window is open, in a file beside the service's own. The engine runs in another process and has
 * to know it at the moment it writes: a window that opens in the middle of a run shows a question that the run was about
 * to close (ADR 0119). The service marks it before it answers the window's `subscribe`, so before the window reads
 * anything.
 */
export function markWindowOpen(open: boolean, dir = meetingsServiceDir()): void {
    try {
        if (open) {
            atomicWriteFileSync(markFile(dir), String(process.pid), { mode: 0o600 });
        } else {
            unlinkSync(markFile(dir));
        }
    } catch (error) {
        const gone = error instanceof Error && "code" in error && error.code === "ENOENT";

        if (open || !gone) {
            log.warn({ error, open }, "the mark of an open Meetings window could not be changed");
        }
    }
}

/** Whether a window is open now. The mark of a service that is gone counts for nothing. */
export function windowIsOpen(dir = meetingsServiceDir()): boolean {
    try {
        const file = markFile(dir);
        return isProcessAliveSince(Number(readFileSync(file, "utf8")), statSync(file).ctimeMs);
    } catch (error) {
        log.debug({ error }, "no Meetings window is marked as open");
        return false;
    }
}
