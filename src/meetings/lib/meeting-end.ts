import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingStore } from "@genesiscz/utils/meetings/record";
import { askAtMeetingEnd, hasOpenAssignSteps } from "./assign";
import { requestAfterRecording } from "./engine-jobs/request";
import { saveMarksCheck } from "./own-recording/marks-check-read";
import { hasSourceAudioToWatch } from "./watch";
import { ensureWatcher, shouldStartWatcherForRecording } from "./watcher";

const { log } = logger.scoped("meetings-watch-cmd");

/**
 * What follows every end of a meeting a command sees: the check of our own call marks, the engine's own run, then the
 * question for the project.
 */
export async function meetingEnded(store: MeetingStore, meetingId: string): Promise<void> {
    await checkMarksAtEnd(store, meetingId);
    await requestAfterRecording(store, meetingId);
    await askProjectAtEnd(store, meetingId);
}

/** Before the engine's run, which can wait for hours: whether the marks of this call can be believed. Never throws. */
async function checkMarksAtEnd(store: MeetingStore, meeting: string): Promise<void> {
    try {
        const config = await new MeetingsConfigStore(store.storage).read();
        await saveMarksCheck({ store, meeting, config });
    } catch (error) {
        log.warn({ error, meeting }, "the marks of the call window could not be checked at the meeting end");
    }
}

/**
 * "Ask each time" at the end of a meeting (the recorder's stop, a source link that ends it), then the watcher, so the
 * answer is read back even while autoRecord is off. A scratch store with autostart off gets no watcher, as at
 * `record start` (`shouldStartWatcherForRecording`). Never throws; every failure is a warning naming the meeting.
 */
export async function askProjectAtEnd(store: MeetingStore, meetingId: string): Promise<void> {
    const asked = await askAtMeetingEnd(store, meetingId);

    if (!asked.formId && !hasOpenAssignSteps(store) && !hasSourceAudioToWatch(store)) {
        return;
    }

    try {
        if (!(await shouldStartWatcherForRecording())) {
            log.info({ meeting: meetingId }, "no watcher at the meeting end: a scratch store with autostart off");
            return;
        }

        await ensureWatcher();
    } catch (err) {
        log.warn({ err, meeting: meetingId }, "the watcher that reads the project answer back did not start");
    }
}
