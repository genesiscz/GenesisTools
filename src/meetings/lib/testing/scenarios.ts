import { env } from "@genesiscz/utils/env";
import { type JoinPart, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { Storage } from "@genesiscz/utils/storage/storage";
import { joinedCopyRef } from "../joined-source";
import { saveSourceCopy } from "../source-copy";

export interface Scenario {
    firstMicFraction: number;
    guests: readonly string[];
}

export const ordinary: Scenario = { firstMicFraction: 1, guests: ["Robin Vale"] };
export const crowded: Scenario = { firstMicFraction: 1, guests: ["Robin Vale", "Kim Vale"] };

// A join owns its evidence, clock and transcript. This uses the real loader without
// falling back to the provider when a test runs on a machine that has an account.
export async function makeCall({
    scenario,
    store = new MeetingStore(new Storage(`behavior-${crypto.randomUUID()}`)),
    project = true,
}: {
    scenario: Scenario;
    store?: MeetingStore;
    project?: boolean;
}) {
    if (!env.tools.hasExplicitHome()) {
        throw new Error("Meeting fixtures require a private data home");
    }
    const start = "2026-02-02T10:00:00.000Z";
    const host = "Alex Elm";
    const parts: JoinPart[] = [0, 1].map((i) => ({
        record: `piece-${i}`,
        title: "Planning",
        sourceId: "wisprflow",
        sourceMeetingId: `part-${i}`,
        zeroAt: new Date(Date.parse(start) + i * 10000).toISOString(),
        firstLine: i,
        offsetMs: i * 10000,
        endSec: (i + 1) * 10,
    }));
    const ref = joinedCopyRef(parts);
    const meeting: SourceMeeting = {
        sourceMeetingId: ref.sourceMeetingId,
        title: "Planning",
        start,
        end: "2026-02-02T10:00:20.000Z",
        participants: [],
        speakers: [],
        folders: [],
        transcript: [
            { speaker: "Speaker 1", startSec: 0, endSec: 10, text: "I will send the updated notes on Friday." },
            { speaker: "Speaker 2", startSec: 10, endSec: 20, text: "We should review the draft before sending it." },
        ],
    };
    const record = await store.create(
        {
            title: meeting.title,
            start,
            end: meeting.end,
            createdBy: "new",
            ...(project ? { project: "orchard" } : {}),
            version: 2,
            join: { version: 2, at: start, backup: "fixture-backup", parts },
            sources: { wisprflow: { meetingId: ref.sourceMeetingId } },
            seats: { room: [host], remote: scenario.guests.map((name) => ({ name })) },
            participants: [host, ...scenario.guests].map((name) => ({
                name,
                self: name === host,
                from: ["platform-roster"],
                firstSeenSec: 0,
            })),
        },
        { command: "new", change: "fixture" }
    );
    const dir = store.folder(record.id);
    saveSourceCopy(dir, "meeting", ref, meeting);
    saveSourceCopy(dir, "clock", ref, { startedAt: start });
    const split = 10 * scenario.firstMicFraction;
    saveSourceCopy(dir, "evidence", ref, {
        files: [],
        speaking: [],
        segments: [
            { startSec: 0, endSec: split, channel: "mic" },
            { startSec: split, endSec: 20, channel: "system" },
        ],
    });
    return { store, record, meeting };
}
