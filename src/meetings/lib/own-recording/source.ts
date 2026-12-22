import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence, TranscriptSource } from "@genesiscz/utils/meetings/sources";
import { CallTimeline } from "../call-timeline";
import { MEETING_PLATFORMS } from "../platforms";
import { hasClockStep, meetingSound, readAudioRows, readSoundClock, SOUND_CLOCK_FILE } from "../sound";
import { NativeCallWindow } from "./call-window";
import { readOwnChannels } from "./channels";
import { OWN_CHANNELS_FILE, OWN_TRANSCRIPT_FILE } from "./files";
import { followedCall, liveCall } from "./live-call";
import { CALL_READINGS_FILE, readOwnReadings } from "./readings";
import { readOwnWords } from "./words";

/**
 * What our own recorder knows about a meeting: its files in the meeting folder. The id of its meeting is the id of the
 * record. Its times are on the record's stored clock (`CallTimeline.stored`), the clock a record without another source
 * has always had, so an item on such a record keeps its second when our words become its lines.
 */
export function ownRecordingSource(store: MeetingStore): TranscriptSource {
    const recordOf = (id: string): MeetingRecord => {
        const record = store.read(id);

        if (!record) {
            throw new Error(`There is no meeting ${id} for the recording to belong to.`);
        }

        return record;
    };

    return {
        id: "recorder",
        label: "Our own recording",
        facts: ["words", "channels", "speaking", "participants", "sound", "live"],
        load: async (id) => {
            const record = recordOf(id);
            const words = readOwnWords(store.folder(id));

            if (!words) {
                throw new Error(
                    `The recording of ${id} has no words yet. Make them: ${toolCommand("meetings", "transcribe", id)}`
                );
            }

            return {
                sourceMeetingId: id,
                title: record.title,
                start: CallTimeline.stored(record).clock.startedAt,
                ...(record.end ? { end: record.end } : {}),
                participants: record.participants,
                speakers: [],
                transcript: words.transcript,
                folders: [],
            };
        },
        revision: async (id) => {
            const folder = store.folder(id);
            const files = [OWN_TRANSCRIPT_FILE, CALL_READINGS_FILE, OWN_CHANNELS_FILE].map((name) =>
                fileIdentity(join(folder, name))
            );
            // The speech is saved in the seconds of each file, and the clock places it. A clock with a step is measured
            // after the speech was read, so it has to count as a change.
            const steps = hasClockStep(readSoundClock(folder)) ? [fileIdentity(join(folder, SOUND_CLOCK_FILE))] : [];
            return files.some(Boolean)
                ? sha256Json([files, CallTimeline.stored(recordOf(id)).clock.startedAt, ...steps])
                : null;
        },
        describe: (meeting) => ({ meetingId: meeting.sourceMeetingId }),
        // The recorder is taught no words.
        dictionary: async () => [],
        recordingClock: async (id) => ({ startedAt: CallTimeline.stored(recordOf(id)).clock.startedAt }),
        evidence: async (id) => {
            const folder = store.folder(id);
            const made = [OWN_CHANNELS_FILE, CALL_READINGS_FILE].filter((name) => existsSync(join(folder, name)));
            // Most recordings have neither file yet, and reading the record costs a third of an evidence read.
            return made.length > 0 ? ownEvidence({ folder, record: recordOf(id), made }) : null;
        },
        liveRecording: async () => {
            const now = Date.now();
            const port = new NativeCallWindow();

            try {
                return await liveCall({ port, now, followed: await followedCall(store, now) });
            } finally {
                port.close();
            }
        },
        calendarEntries: async () => ({ ok: false, from: "recorder", reason: "Our own recording has no calendar." }),
        folders: async () => [],
        // A recording belongs to its record from the start, so there is never one to link.
        meetingsBetween: async () => [],
        meetingFolders: async () => [],
        folderWrite: {
            supported: false,
            reason: "Our own recording has no folders.",
            manualStep: "Set the meeting's project instead.",
        },
    };
}

/**
 * The speech on our tracks and the reads of the call's window. The tracks carry their measured correction already, and
 * the reads have a wall time; both are placed on the record's stored clock. Null when no file in `made` answers.
 */
function ownEvidence(options: {
    folder: string;
    record: MeetingRecord;
    made: readonly string[];
}): MeetingEvidence | null {
    const { folder, record, made } = options;
    const timelineZeroMs = CallTimeline.stored(record).zeroMs;
    const channels = made.includes(OWN_CHANNELS_FILE)
        ? readOwnChannels(folder, recorderTracksOf(folder, timelineZeroMs))
        : undefined;
    const readings = made.includes(CALL_READINGS_FILE) ? readOwnReadings(folder, timelineZeroMs) : undefined;

    if (!channels && !readings) {
        return null;
    }

    const selfName = record.participants.find((person) => person.self)?.name;
    const platform = readings?.platform && MEETING_PLATFORMS[readings.platform].sourceNames[0];
    const names = [...(channels ? [OWN_CHANNELS_FILE] : []), ...(readings ? [CALL_READINGS_FILE] : [])];
    return {
        ...(selfName ? { selfName } : {}),
        ...(platform ? { platform } : {}),
        segments: channels?.segments ?? [],
        speaking: readings?.speaking ?? [],
        ...(readings?.people.length
            ? { participants: readings.people.map((name) => ({ name, from: ["platform-roster" as const] })) }
            : {}),
        files: names.map((name) => ({ name: basename(name), bytes: statSync(join(folder, name)).size })),
        coverage: { channels: channels?.coverage ?? [], speaking: readings?.coverage ?? [] },
    };
}

/** Our tracks alone: another source's sound needs a probe of its file, and nothing here reads it. */
function recorderTracksOf(folder: string, timelineZeroMs: number) {
    const clock = readSoundClock(folder);
    return meetingSound({
        folder,
        timelineZeroMs,
        rows: readAudioRows(folder),
        ...(clock ? { clock } : {}),
        tracks: "best",
    }).tracks;
}
