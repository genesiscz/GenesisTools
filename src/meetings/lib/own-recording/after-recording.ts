import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { OpenedMeeting } from "../opened-meeting";
import { type LinkedSource, sourceRefOf } from "../sources";
import { measureOwnChannels } from "./channels";
import { saveMarksCheck } from "./marks-check-read";
import { recorderTracksOf } from "./recorder-tracks";
import { wantsOwnWords } from "./setting";
import { type MadeOwnWords, notesOf, transcribeOwnRecording } from "./words";

const { log } = logger.scoped("meetings-own-recording");

export interface OwnRecordingStep {
    store: MeetingStore;
    record: MeetingRecord;
    config: MeetingsConfig;
    signal: AbortSignal;
    onProgress: (doneSec: number, totalSec: number) => void;
}

/** What the step did, in sentences for the job. `lines` false: the meeting still has no transcript. */
export interface OwnRecordingDone {
    lines: boolean;
    notes: string[];
}

/**
 * What the engine's job needs of our own recording before it reads the meeting: its words when no source gave any, else
 * where our tracks have speech when the source of the lines gives no channels. Both are saved, so a job that runs
 * again finds them made. Then our call marks are checked once more: now the speech is measured, and another source may
 * have its own marks.
 */
export async function prepareOwnRecording(options: PrepareOptions): Promise<OwnRecordingDone> {
    const done = await prepared(options);
    const { store, record, config, linked } = options;
    await saveMarksCheck({ store, meeting: record.id, config, ...(linked ? { linked } : {}) });
    return done;
}

type PrepareOptions = OwnRecordingStep & {
    transcribe?: typeof transcribeOwnRecording;
    measure?: typeof measureOwnChannels;
    /** Tests pass a fake, so no reading touches this Mac's own source. */
    linked?: LinkedSource;
};

async function prepared(options: PrepareOptions): Promise<OwnRecordingDone> {
    const { store, record, config, signal, onProgress } = options;
    const opened = OpenedMeeting.of(store, record, options.linked, config);

    if (wantsOwnWords(store, record, config)) {
        const made = await (options.transcribe ?? transcribeOwnRecording)({ opened, signal, onProgress });
        return { lines: made.use !== "nothing", notes: [madeNote(made), ...notesOf(made)] };
    }

    if (!sourceRefOf(record)) {
        return { lines: false, notes: [] };
    }

    try {
        const [owner] = await opened.evidenceParts();
        const tracks = recorderTracksOf(store.folder(record.id), (await opened.timeline()).zeroMs);

        if (owner && !owner.failure && !owner.evidence?.segments.length && tracks.length > 0) {
            const channels = await (options.measure ?? measureOwnChannels)({
                folder: store.folder(record.id),
                tracks,
                signal,
            });
            log.info(
                { meeting: record.id, segments: channels?.segments.length ?? 0 },
                "own channels fill the source's gap"
            );
        }
    } catch (error) {
        signal.throwIfAborted();
        // The meeting reads without it, as it did before the measurement existed.
        log.warn({ error, meeting: record.id }, "our own channels could not be measured for the engine");
    }

    return { lines: true, notes: [] };
}

function madeNote({ use, transcript, model, unread }: MadeOwnWords): string {
    const count = `${transcript.length} ${transcript.length === 1 ? "line" : "lines"}`;

    if (use === "nothing") {
        return unread.length > 0
            ? "Nobody speaks in the part of the recording that could be read, so the meeting has no transcript."
            : "Nobody speaks in the recording, so the meeting has no transcript.";
    }

    return use === "lines"
        ? `No other source wrote the meeting down, so its ${count} come from our own recording (${model}).`
        : `Another source gave the transcript in the meantime. The ${count} of our own recording are kept for comparison.`;
}
