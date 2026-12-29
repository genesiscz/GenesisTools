import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { clipsDir } from "./paths";

/**
 * "Stop all" when the disk is full. The key auto.paused of config.json is the truth, and a new version of that file needs
 * room. On a full disk nothing can be made or renamed, but one byte of a file that is there can still be written over
 * (measured on APFS, 2026-12-28). So this file waits from before, and it counts only while the settings do not know yet.
 */
const MARKS = { nothing: "0", stopped: "1", goesOn: "2" } as const;
type Mark = keyof typeof MARKS;

const markPath = () => clipsDir("stopped.json");

/** The service looks twice a second, so one kind of failure is logged once. */
let toldFailure: string | null = null;

/** What he pressed last and what the settings could not keep, or null. */
export function markedPause(): boolean | null {
    try {
        const mark = readFileSync(markPath(), "utf8").charAt(0);
        return mark === MARKS.stopped ? true : mark === MARKS.goesOn ? false : null;
    } catch (error) {
        // Before the first service there is no such file.
        const code = error instanceof Error && "code" in error ? String(error.code) : String(error);

        if (code !== "ENOENT" && code !== toldFailure) {
            toldFailure = code;
            logger.warn({ error, path: markPath() }, "[clips] the mark of a stop could not be read");
        }

        return null;
    }
}

/** Makes the file while there is room. Without it a full disk only means that a new start does not know of the stop. */
export function readyMark(): void {
    if (existsSync(markPath())) {
        return;
    }

    try {
        mkdirSync(dirname(markPath()), { recursive: true });
        writeFileSync(markPath(), MARKS.nothing, { flag: "wx" });
    } catch (error) {
        logger.debug({ error }, "[clips] the mark for a full disk could not be made");
    }
}

/** Writes over the one byte. False when even that did not work. */
export function markPause(mark: Mark): boolean {
    if (!existsSync(markPath())) {
        return false;
    }

    try {
        const file = openSync(markPath(), "r+");

        try {
            writeSync(file, MARKS[mark], 0);
        } finally {
            closeSync(file);
        }

        return true;
    } catch (error) {
        logger.warn({ error }, "[clips] the mark of a stop could not be written");
        return false;
    }
}
