/**
 * What a meeting knows in each arm of the comparison of our own recording with the other app (`compare.ts`). An arm is
 * data that `finish.ts --evidence <arm>` puts into the replay folder. The engine is the same in all of them.
 *
 * The two arms of our recording alone take the real path of a recording that no other app has: the record names
 * `recorder` as the owner of its lines, the sound is our two tracks as one file, and nothing of the other app is in the
 * folder. Only the words are the other app's, because the ear truth is saved by line. Their labels name a side
 * ("Speaker 1", "Speaker 2"), as the labels of our own words do.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { CallReading, CallReadingReason } from "@genesiscz/utils/meetings/call-reading";
import { collectEcho } from "@genesiscz/utils/meetings/echo";
import { channelEnergy } from "@genesiscz/utils/meetings/energy";
import type { MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import type { MeetingRecord, MeetingStore, PreservedSourceAudio } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence, MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import {
    type EvidenceSegment,
    lineChannelShares,
    type SpeakingObservation,
} from "@genesiscz/utils/transcribe/evidence";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { validUntil } from "../../../../src/meetings/lib/evidence-sources";
import { OpenedMeeting } from "../../../../src/meetings/lib/opened-meeting";
import { measureOwnChannels, type OwnChannels } from "../../../../src/meetings/lib/own-recording/channels";
import { LIFE_SIGN_MS } from "../../../../src/meetings/lib/own-recording/readings";
import { recorderTracksOf } from "../../../../src/meetings/lib/own-recording/recorder-tracks";
import { writeTwoChannels } from "../../../../src/meetings/lib/own-recording/two-channels";
import { platformOfSourceName } from "../../../../src/meetings/lib/platforms";
import { LineClock, readSoundClock } from "../../../../src/meetings/lib/sound-clock";
import { localCompletionSource } from "../../../../src/meetings/lib/sources";

export const EVIDENCE_ARM_IDS = ["other-app", "own-channels", "own-readings", "both", "both-own-first"] as const;
export type EvidenceArmId = (typeof EVIDENCE_ARM_IDS)[number];

export interface EvidenceArm {
    readonly text: string;
    /** The file in which the engine hears the two sides of the call. */
    readonly sound: "other app" | "our tracks";
    /** Our recording alone: it owns the lines, and nothing of the other app is there. */
    readonly alone: boolean;
    /** The measured speech of our tracks is there. */
    readonly channels: boolean;
    /** The other app's marks stand in our own file, as if our reader had seen them. */
    readonly readings: boolean;
    /** Another order of the sources than the saved setting. */
    readonly prefer?: readonly MeetingSourceId[];
}

export const EVIDENCE_ARMS: Readonly<Record<EvidenceArmId, EvidenceArm>> = {
    "other-app": { text: "other app alone", sound: "other app", alone: false, channels: false, readings: false },
    "own-channels": {
        text: "our channels, no call window",
        sound: "our tracks",
        alone: true,
        channels: true,
        readings: false,
    },
    "own-readings": {
        text: "our channels and call window",
        sound: "our tracks",
        alone: true,
        channels: true,
        readings: true,
    },
    both: { text: "both, today's order", sound: "other app", alone: false, channels: true, readings: false },
    "both-own-first": {
        text: "both, our channels first",
        sound: "other app",
        alone: false,
        channels: true,
        readings: false,
        prefer: ["recorder", "wisprflow"],
    },
};

/** The other app's names for a read that failed, as our reader would call them. */
const READ_REASONS: Readonly<Record<string, CallReadingReason>> = {
    source_occluded: "covered",
    source_hidden: "hidden",
    source_missing: "no-window",
    partial_tree: "partial-tree",
    partial_coverage: "partial-tree",
    indicator_unavailable: "no-marker",
};

/** The other app saves changes only. This long without one is a hole, as `longSilences` has it. */
const LONG_SILENCE_SEC = 600;

/**
 * The other app's marks as the rows of our own reader: wall time, a row at each change and one each minute while nothing
 * changes. So a mark holds until the next one, and not for ten seconds, because our reader looks every second.
 */
export function asCallReadings(options: {
    speaking: readonly SpeakingObservation[];
    people: readonly string[];
    platform: MeetingPlatformId;
    clock: LineClock;
}): CallReading[] {
    const { platform, clock } = options;
    const people = [...options.people];
    const base = { version: 1, platform, reader: "accessibility" } as const;
    const sorted = options.speaking.toSorted((a, b) => a.tSec - b.tSec);
    const rows = sorted.flatMap((reading, index): CallReading[] => {
        const next = sorted[index + 1]?.tSec;
        const gone = next === undefined || next - validUntil(reading) >= LONG_SILENCE_SEC;
        const at = clock.msAt(reading.tSec);
        const until = clock.msAt(gone ? validUntil(reading) : next);
        const row: CallReading = {
            ...base,
            at: Math.round(at),
            speaking: reading.speakingUnknown ? null : [...reading.speaking],
            muted: reading.muted ? [...reading.muted] : null,
            people: reading.speakingUnknown ? null : people,
            ...(reading.speakingUnknown ? { reason: READ_REASONS[reading.reason ?? ""] ?? "read-failed" } : {}),
        };
        const signs = Array.from({ length: Math.max(0, Math.ceil((until - at) / LIFE_SIGN_MS) - 1) }, (_, sign) => ({
            ...row,
            at: Math.round(at + (sign + 1) * LIFE_SIGN_MS),
        }));
        // No list and no reason: the reader stopped here.
        const stop = { ...base, at: Math.round(until), speaking: null, muted: null, people: null };
        return [row, ...signs, ...(gone ? [stop] : [])];
    });
    return rows.toSorted((a, b) => a.at - b.at);
}

/** The side of each line by our own channels alone: the larger share, and for a line without speech the nearest speech. */
export function sidesOf(
    entries: readonly TranscriptEntry[],
    segments: readonly EvidenceSegment[]
): Array<EvidenceSegment["channel"]> {
    const shares = new Map(
        lineChannelShares({ entries: [...entries], segments: [...segments] }).map((line) => [line.index, line.share])
    );
    return entries.map(({ startSec = 0 }, index) => {
        const share = shares.get(index);

        if (share !== undefined) {
            return share >= 0.5 ? "mic" : "system";
        }

        const away = (segment: EvidenceSegment) => Math.max(segment.startSec - startSec, startSec - segment.endSec);
        return segments.toSorted((a, b) => away(a) - away(b))[0]?.channel ?? "system";
    });
}

/** The lines as our own words would be saved: a number for each side, and no name. */
export function ownLines(entries: readonly TranscriptEntry[], segments: readonly EvidenceSegment[]): TranscriptEntry[] {
    const sides = sidesOf(entries, segments);
    return entries.map(({ startSec = 0, endSec, text }, index) => {
        const speakerId = sides[index] === "mic" ? 1 : 2;
        // Without its own end a line lasts until the next one, also across the gap between two recordings.
        const ends = endSec === undefined ? {} : { endSec };
        return { id: `own-${index}`, startSec, ...ends, speakerId, speaker: `Speaker ${speakerId}`, text };
    });
}

/** Who says that a person was there, when it is the other app: its own list, or the call window that it read. */
const OTHER_APP = new Set(["platform-roster", "source", "wisprflow"]);

/**
 * The record of a recording that only our recorder made. The seats, the project, the calendar and the attendance report
 * of the call stay, because none of them comes from the other app.
 */
export function ownAloneRecord(
    record: MeetingRecord,
    own: { startedAt: string; audio: PreservedSourceAudio }
): MeetingRecord {
    const participants = record.participants.flatMap((person) => {
        const from = person.from.filter((origin) => !OTHER_APP.has(origin));
        const stays = person.stays?.filter((stay) => stay.source !== "platform-roster" && stay.source !== "indicator");
        return from.length
            ? [{ ...person, from, firstSeenSec: undefined, stays: stays?.length ? stays : undefined }]
            : [];
    });
    return {
        ...record,
        sources: { recorder: { meetingId: record.id } },
        audio: { sources: { recorder: own.audio } },
        // Version 2 says that a record is joined. Our tracks of a joined meeting lie on one clock already.
        version: 1,
        join: undefined,
        participants,
        recordedBy: undefined,
        evidence: undefined,
        sections: record.attendance ? record.sections : undefined,
        recording: { ...record.recording, clock: { source: "recorder", startedAt: own.startedAt } },
    };
}

/** Everything of our own side that an arm needs, made once per meeting and kept in the scratch store. */
export interface OwnSide {
    /** Wall time of second 0 of the lines. */
    startedAt: string;
    audio: PreservedSourceAudio;
    segments: EvidenceSegment[];
    transcript: TranscriptEntry[];
    readings: CallReading[];
}

const SIDE_FILE = join("evidence", "own-arm.json");
/** The caches that belong to our two tracks as one file, by the name that the engine reads them under. */
export const OWN_SOUND_CACHES: Readonly<Record<string, string>> = {
    "energy.bin": "own-arm-energy.bin",
    "echo.json": "own-arm-echo.json",
    "voice-turns.json": "own-arm-voice-turns.json",
};

export function readOwnSide(folder: string): OwnSide | undefined {
    const file = join(folder, SIDE_FILE);

    if (!existsSync(file)) {
        return undefined;
    }

    // A damaged cache is built again, or the meeting would be left out of every later run.
    try {
        return SafeJSON.parse(readFileSync(file, "utf8")) as OwnSide;
    } catch {
        return undefined;
    }
}

async function otherEvidence(
    store: MeetingStore,
    record: MeetingRecord
): Promise<{
    opened: OpenedMeeting;
    evidence: MeetingEvidence;
}> {
    const linked = await localCompletionSource(record, store, { requireCopy: true });
    const evidence = await linked.source.evidence(linked.sourceMeetingId);

    if (!evidence?.segments.length) {
        throw new Error(`${record.id}: the other app gave no channels, so there is nothing to compare with`);
    }

    return { opened: OpenedMeeting.of(store, record, linked), evidence };
}

/** Measures our tracks and writes them as one file, in the scratch store. A second call reads what the first one kept. */
export async function prepareOwnSide(store: MeetingStore, record: MeetingRecord): Promise<OwnSide> {
    const folder = store.folder(record.id);
    const kept = readOwnSide(folder);

    if (kept) {
        return kept;
    }

    const { opened, evidence } = await otherEvidence(store, record);
    const { zeroMs } = await opened.timeline();
    const tracks = recorderTracksOf(folder, zeroMs);
    const channels: OwnChannels | undefined = await measureOwnChannels({ folder, tracks });

    if (!channels?.segments.length) {
        throw new Error(`${record.id}: no speech was measured on our own tracks`);
    }

    const audio = await writeTwoChannels({ folder, sourceMeetingId: record.id, tracks });
    const cache = (name: string) => join(folder, "evidence", OWN_SOUND_CACHES[name]!);
    await channelEnergy(audio.path, cache("energy.bin"));
    await collectEcho({ audioPath: audio.path, cachePath: cache("echo.json"), layout: "left-mic" });
    const platform = platformOfSourceName(evidence.platform);
    const side: OwnSide = {
        startedAt: new Date(zeroMs).toISOString(),
        audio,
        segments: channels.segments,
        transcript: ownLines((await opened.meeting()).transcript, channels.segments),
        readings: platform
            ? asCallReadings({
                  speaking: evidence.speaking,
                  people: (evidence.participants ?? []).map((person) => person.name),
                  platform: platform.id,
                  clock: new LineClock(zeroMs, readSoundClock(folder)),
              })
            : [],
    };
    atomicWriteFileSync(join(folder, SIDE_FILE), SafeJSON.stringify(side), { mode: 0o600 });
    return side;
}
