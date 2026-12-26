import { join } from "node:path";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { ANSWER_LOG_FILE, type RoundEndReason } from "./answer-log";
import { ListenSession, type ListenSessionOptions } from "./listen-session";
import { OpenedMeeting } from "./opened-meeting";

/** A round over one meeting with its log, its limits from the config, and the meeting's own sound and lines for a split. */
export function meetingRound(
    options: {
        store: MeetingStore;
        meeting: MeetingRecord;
        opened: OpenedMeeting;
        settings: MeetingsConfig;
    } & Omit<ListenSessionOptions, "logPath" | "minPriority" | "longestClipSec" | "split" | "store" | "meeting">
): ListenSession {
    const { store, meeting, opened, settings, ...round } = options;
    const { minPriority, longestClipSec } = settings.global.playback.listen;
    return new ListenSession({
        ...round,
        store,
        meeting,
        logPath: join(store.folder(meeting.id), ANSWER_LOG_FILE),
        minPriority,
        longestClipSec,
        split: {
            transcript: async (record) =>
                (await (record.id === opened.record.id ? opened : OpenedMeeting.of(store, record)).meeting())
                    .transcript,
            micShare: async () => (await opened.energy()).share,
            segments: async () => (await opened.evidence())?.segments ?? [],
        },
    });
}

/**
 * Runs the round. Ctrl-C outside a prompt (while a clip is cut) ends the process; the exit handler still closes the
 * round.
 */
export async function runRound(session: ListenSession): Promise<RoundEndReason> {
    const onExit = (): void => session.end("aborted");
    const onSigint = (): void => process.exit(130);
    process.once("exit", onExit);
    process.once("SIGINT", onSigint);

    try {
        return await session.run();
    } finally {
        process.off("exit", onExit);
        process.off("SIGINT", onSigint);
    }
}
