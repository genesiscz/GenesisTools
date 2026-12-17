import type { ChannelLayout } from "@genesiscz/utils/meetings/energy";
import { nameKey } from "@genesiscz/utils/meetings/people";
import { type MeetingRecord, meetingRecordSchema } from "@genesiscz/utils/meetings/record";
import { roomSeatNames } from "@genesiscz/utils/meetings/seats";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { ownerKey, refused, voiceLibrarySchema } from "@genesiscz/utils/meetings/voice-library";
import { sourceRefOf } from "../../../src/meetings/lib/sources";

/** Only a blind archive without cached echo can upgrade a previously unknown side. */
export function replayLayout(
    version: 1 | 2,
    stored: ChannelLayout,
    measured: ChannelLayout | undefined,
    echo: boolean
): ChannelLayout {
    if (!measured || (stored !== measured && (version !== 2 || stored !== "unknown" || echo))) {
        throw new Error("Missing or incompatible channel calibration");
    }
    return measured;
}

/** The scorer owns the original record. The prediction process gets a new allowlisted value.
 * Seats are a separate experimental condition. Their label mappings can contain human answers.
 */
export function blindSourceRecord({
    original,
    source,
    withSeats,
}: {
    original: MeetingRecord;
    source: SourceMeeting;
    withSeats: boolean;
}): MeetingRecord {
    const ref = sourceRefOf(original);
    const audio = ref && original.audio?.sources[ref.sourceId];
    if (
        !ref ||
        !audio ||
        audio.pieces ||
        original.join ||
        source.sourceMeetingId !== ref.sourceMeetingId ||
        audio.sourceMeetingId !== source.sourceMeetingId
    ) {
        throw new Error("Historical replay requires a single recording of the same source");
    }

    const participants = source.participants.map(({ name, self, from, firstSeenSec }) => ({
        name,
        self,
        from,
        firstSeenSec,
    }));
    const seats =
        withSeats && original.seats
            ? {
                  room: original.seats.room,
                  remote: original.seats.remote.map(({ name, fromSec, toSec }) => ({ name, fromSec, toSec })),
                  microphones: original.seats.microphones?.map(({ id, deviceId, people }) => ({
                      id,
                      deviceId,
                      people,
                  })),
              }
            : undefined;
    if (seats) {
        const roster = new Set(participants.map((p) => nameKey(p.name)));
        for (const name of [...roomSeatNames(seats), ...seats.remote.map((row) => row.name)]) {
            if (!roster.has(nameKey(name))) {
                participants.push({ name, from: ["user"], self: undefined, firstSeenSec: undefined });
                roster.add(nameKey(name));
            }
        }
    }

    const capture = original.recording;
    return meetingRecordSchema.parse({
        id: "unreviewed",
        title: source.title,
        start: source.start,
        end: source.end,
        createdAt: source.start,
        createdBy: "new",
        sources: { [ref.sourceId]: { meetingId: ref.sourceMeetingId } },
        audio: { sources: { [ref.sourceId]: audio } },
        platform: original.platform,
        recordedBy: original.recordedBy,
        participants,
        seats,
        evidence: { channels: original.evidence?.channels },
        recording: capture && {
            startedAt: capture.startedAt,
            stoppedAt: capture.stoppedAt,
            status: capture.status,
            displaySpans: capture.displaySpans,
            spans: capture.spans,
            clock: capture.clock,
        },
    });
}

/** Conservative replay from the surviving bank. Exclude undated acquisitions, transfers and issue
 * metadata before the worker starts. A bank from after a refusal cannot recreate an older bank. */
export function priorHistory(
    raw: unknown,
    target: Pick<MeetingRecord, "project" | "start" | "id" | "voiceRootMeeting">,
    audio: string
) {
    const bank = voiceLibrarySchema.parse(raw);
    const cutoff = Date.parse(target.start);
    const own = new Set([target.id, target.voiceRootMeeting]);
    if (
        !target.project ||
        !Number.isFinite(cutoff) ||
        bank.samples.some(
            (row) =>
                row.project !== target.project ||
                own.has(row.meeting) ||
                own.has(row.source.rootMeeting) ||
                !(Date.parse(row.confirmedAt) < cutoff) ||
                row.sourceSha === audio
        ) ||
        bank.rejected.some((row) => own.has(row.source.rootMeeting) || !(Date.parse(row.at) < cutoff))
    ) {
        throw new Error("The reference archive overlaps the target, project or time boundary");
    }
    const receipts = Map.groupBy(
        bank.receipts.filter((row) => row.kind === "learn" && row.active !== false),
        (row) => (row.kind === "learn" ? row.id : "")
    );
    const samples = bank.samples.filter((sample) => {
        if (sample.acquiredBy !== "live" || sample.transferred) {
            return false;
        }
        const rows = receipts.get(sample.id),
            receipt = rows?.[0];
        return (
            rows?.length === 1 &&
            receipt?.kind === "learn" &&
            receipt.project === sample.project &&
            receipt.item === sample.question &&
            ownerKey(sample.owner) === ownerKey(receipt.owner) &&
            receipt.revision <= bank.revision &&
            Bun.deepEquals(sample.source, receipt.source) &&
            !refused(bank, sample.source, sample.owner)
        );
    });
    if (!samples.length) {
        throw new Error("The reference archive contains no eligible active acquisition");
    }
    return voiceLibrarySchema.parse({ ...bank, samples, imports: [], receipts: [] });
}
