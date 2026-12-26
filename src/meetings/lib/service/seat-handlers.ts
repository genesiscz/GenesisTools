import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { isRosterControl, nameKey } from "@genesiscz/utils/meetings/people";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { OpenedMeeting } from "../opened-meeting";
import { speakingEvidence } from "../platforms";
import { roomDeviceOffers } from "../room-devices";
import {
    decidedSeatRanges,
    explicitPreviewSeats,
    includeCallSpeakers,
    includeSeatVoiceHints,
    suggestSeats,
} from "../seat-suggest";
import type { SeatVoiceHint } from "../seat-voice";
import { readSourceCopy } from "../source-copy";
import { type LinkedSource, sourceRefOf } from "../sources";
import { mergeMatcher } from "../speaker-scores";

const { log } = logger.scoped("meetings-service");

async function seatEvidence(opened: OpenedMeeting) {
    const [meeting, energy, evidence] = await Promise.all([
        opened.meeting().catch((error: unknown) => {
            log.warn({ error, meeting: opened.record.id }, "seat suggestions without transcript lines");
            return undefined;
        }),
        opened.energy().catch((error: unknown) => {
            log.warn({ error, meeting: opened.record.id }, "seat suggestions without channel energy");
            return undefined;
        }),
        opened.evidence().catch((error: unknown) => {
            log.warn({ error, meeting: opened.record.id }, "seat suggestions without source evidence");
            return undefined;
        }),
    ]);
    const stored = opened.record.evidence?.indicator;
    const source =
        !evidence?.speaking.length && stored?.length
            ? speakingEvidence(opened.record, {
                  files: [],
                  segments: [],
                  ...evidence,
                  speaking: stored,
                  mutedCarrySec: (await opened.config()).global.suggest.mutedCarrySec,
              })
            : evidence;
    const lines = lineEvidence(
        meeting?.transcript ?? [],
        source ?? { segments: [], speaking: [] },
        undefined,
        energy?.share
    );
    // A failed source read could hide a mute. Decided lines can still use the raw energy that was readable.
    return { meeting: evidence === undefined ? undefined : meeting, lines, calibration: energy?.calibration };
}

/** Some older records lost the recorder's row during import. Use the saved source's explicit
 * self account only in the preview, and only if its separate microphone metadata agrees. */
function previewParticipants(record: MeetingRecord, store: MeetingStore) {
    const source = sourceRefOf(record);
    if (
        !source ||
        record.join ||
        record.recordedBy ||
        record.seats ||
        record.participants.some((person) => person.self && !isRosterControl(person.name)) ||
        record.attendance?.people.some((person) => person.self)
    ) {
        return record;
    }
    const folder = store.folder(record.id);
    const copy = readSourceCopy(folder, "meeting", source)?.value;
    if (
        !copy ||
        copy.recordedBy ||
        copy.sourceMeetingId !== source.sourceMeetingId ||
        !Array.isArray(copy.participants)
    ) {
        return record;
    }
    const [owner, other] = copy.participants.filter((person) => person?.self === true);
    if (!owner || other || typeof owner.name !== "string" || !nameKey(owner.name) || isRosterControl(owner.name)) {
        return record;
    }
    const recorder = readSourceCopy(folder, "evidence", source)?.value?.selfName;
    if (
        typeof recorder !== "string" ||
        recorder.trim().normalize("NFC") !== owner.name.trim().normalize("NFC") ||
        record.participants.some((person) => nameKey(person.name) === nameKey(owner.name))
    ) {
        return record;
    }
    return { ...record, participants: [...record.participants, { name: owner.name, self: true, from: [] }] };
}

export async function seatSuggestion({
    store,
    record,
    linked,
    config,
    params,
}: {
    store: MeetingStore;
    record: MeetingRecord;
    linked?: LinkedSource;
    config?: MeetingsConfig;
    params: Pick<Parameters<typeof suggestSeats>[0], "room" | "remote">;
}) {
    const ranges = decidedSeatRanges(record);
    const opened = OpenedMeeting.of(store, record, linked, config);
    let evidence: ReturnType<typeof seatEvidence> | undefined;
    const readEvidence = () => (evidence ??= seatEvidence(opened));
    const source = sourceRefOf(record);
    const lines = source && ranges.length ? (await readEvidence()).lines : [];
    const shown = previewParticipants(record, store);
    const samePerson = mergeMatcher(opened.peopleMerges);
    const suggestion = suggestSeats({
        record: shown,
        ranges,
        lines,
        devices: opened.roomDevices,
        room: params.room,
        remote: params.remote,
        samePerson,
    });
    let hints: ReadonlyArray<SeatVoiceHint> = [];
    if (source && record.project && suggestion.people.some((row) => row.seat === "unsure" && row.confidence === 0)) {
        const { readSeatVoiceHints } = await import("../seat-voice");
        try {
            hints = await readSeatVoiceHints({
                opened,
                people: suggestion.people.map((row) => row.name),
                readEvidence,
                seats: explicitPreviewSeats({ saved: record.seats, edits: params, suggested: suggestion.seats }),
            });
            includeSeatVoiceHints({ record, suggestion, hints });
        } catch (error) {
            log.warn({ error, meeting: record.id }, "seat suggestions without voice matches");
        }
    }
    includeCallSpeakers({ record: shown, suggestion, hints, samePerson });
    const deviceOffers = roomDeviceOffers({
        store,
        meeting: record,
        history: opened.deviceHistory,
        minimum: (await opened.config()).global.speakerLabels.seat.deviceOfferMinMeetings,
    });
    return {
        meeting: record.id,
        current: record.seats ?? null,
        suggestion: { ...suggestion, ...(deviceOffers.length ? { deviceOffers } : {}) },
    };
}
