import { out } from "@genesiscz/utils/logger";
import { SomebodyIsHere } from "./film-reader";

/** "Try again later" (EX_TEMPFAIL of sysexits.h). */
const LATER = 75;

/** The answer of a long run, or null after it stopped because somebody came back to the Mac. */
export async function orLater<T>(run: Promise<T>): Promise<T | null> {
    try {
        return await run;
    } catch (error) {
        if (!(error instanceof SomebodyIsHere)) {
            throw error;
        }

        out.log.warn(
            `Stopped: ${error.message}. What was read is kept, so the same command goes on from there. With --now it runs at once, with a low load.`
        );
        process.exitCode = LATER;
        return null;
    }
}
