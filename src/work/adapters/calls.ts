/** Whether a banner of this Mac waits now: a call runs, and the owner lets a call hold it (`reminders.calls.hold`). */
import { withTimeout } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { readWorkConfig } from "@genesiscz/utils/work/rules/load";
import { resolveReminderSettings } from "@genesiscz/utils/work/triggers/reminders";

const log = logger.child({ component: "work:calls" });
const LOOK_MS = 4_000;

/** A look that fails holds nothing: an urgent banner in a call is better than one that never comes. */
export async function bannersWait(): Promise<boolean> {
    if (!resolveReminderSettings(readWorkConfig().value.machine?.reminders).calls.hold) {
        return false;
    }

    // Loaded only for a banner: every `tools work` command loads this file.
    const { NativeCallWindow, runningCall } = await import("@app/meetings/lib/own-recording/call-window");
    const port = new NativeCallWindow();

    try {
        return (await withTimeout(runningCall(port), LOOK_MS)) !== undefined;
    } catch (error) {
        log.warn({ err: error }, "could not see whether a call runs; the banner does not wait");
        return false;
    } finally {
        port.close();
    }
}
