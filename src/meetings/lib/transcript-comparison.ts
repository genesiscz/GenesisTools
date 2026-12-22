import { isDeepStrictEqual } from "node:util";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { OpenedMeeting } from "./opened-meeting";
import { unknownMeetingText } from "./shared";
import { composedMeeting, savedMeetingSource } from "./sources";
import { correctTranscript } from "./transcript-corrections";

export const channelLevels = z.array(
    z.object({ i: z.number().int().nonnegative(), level: z.string().trim().min(1).nullable() })
);

function segment(entry: TranscriptEntry) {
    return {
        speaker: entry.speaker,
        band: entry.voices?.length || entry.several ? "mixed" : (entry.band ?? "source"),
        suggestedSpeaker: entry.suggestedSpeaker ?? null,
        text: entry.text,
    };
}
type Segment = ReturnType<typeof segment>;

export async function savedTranscript({
    store,
    record,
    config,
}: {
    store: MeetingStore;
    record: MeetingRecord;
    config: MeetingsConfig;
}) {
    const link = savedMeetingSource(record, store);
    if (!link) {
        throw new Error(`${record.id} has no saved transcript. No provider data was requested.`);
    }
    const opened = OpenedMeeting.of(store, record, link);
    const { transcript } = composedMeeting(await opened.meeting());
    const revision = sha256Json([link.source.id, link.sourceMeetingId, transcript]);
    const corrected = correctTranscript({
        record,
        transcript,
        config,
        sourceAddresses: true,
        format: "json",
        withSuggested: true,
        merges: opened.peopleMerges,
    });
    const rows = transcript.map((entry) => ({ fromSec: entry.startSec ?? null, segments: [] as Segment[] }));
    for (const entry of corrected.entries) {
        const row = entry.sourceIndex === undefined ? undefined : rows[entry.sourceIndex];
        if (!row) {
            throw new Error(`The corrected transcript of ${record.id} lost its source address.`);
        }
        row.segments.push(segment(entry));
    }
    return { meeting: record.id, revision, rows };
}

type Saved = Awaited<ReturnType<typeof savedTranscript>>;

function supported(parts: Segment[]) {
    if (parts.length !== 1) {
        return null;
    }
    const entry = parts[0]!;
    return entry.band === "applied" || entry.band === "confirmed" ? entry.speaker : null;
}

/** `tools meetings diff` and `meetings.diff()`: two records, and a third record or a levels file as reference. */
export async function compareMeetings({
    store,
    config,
    left,
    right,
    reference,
}: {
    store: MeetingStore;
    config: MeetingsConfig;
    left: string;
    right: string;
    reference?: string;
}) {
    const load = (ref: string) => {
        const record = store.resolve(ref);
        if (!record) {
            throw new Error(unknownMeetingText(store, ref));
        }

        return savedTranscript({ store, record, config });
    };
    return compareTranscripts({
        left: await load(left),
        right: await load(right),
        reference: reference?.endsWith(".json")
            ? channelLevels.parse(SafeJSON.parse(await Bun.file(reference).text(), { strict: true }))
            : reference
              ? await load(reference)
              : undefined,
    });
}

export function compareTranscripts({
    left: a,
    right: b,
    reference,
}: {
    left: Saved;
    right: Saved;
    reference?: Saved | z.infer<typeof channelLevels>;
}) {
    const levels = Array.isArray(reference) ? reference : undefined;
    const other = reference && !Array.isArray(reference) ? reference : undefined;
    if (a.revision !== b.revision || (other && other.revision !== a.revision)) {
        throw new Error(
            "Different source recordings or transcript revisions. Comparing these by line number would misalign speakers."
        );
    }
    if (levels && (levels.length !== a.rows.length || levels.some((row, i) => row.i !== i))) {
        throw new Error("Channel levels must address every source line in order, starting at index zero.");
    }
    const counts = {
        total: a.rows.length,
        same: 0,
        different: 0,
        lostSupported: 0,
        gainedSupported: 0,
        changedSupported: 0,
        stableSupported: 0,
        textChanges: 0,
    };
    const checks = { left: { compared: 0, disagree: 0 }, right: { compared: 0, disagree: 0 } };
    const lines = a.rows.map(({ fromSec, segments: left }, index) => {
        const right = b.rows[index]!.segments;
        const before = supported(left),
            after = supported(right);
        const change =
            before === after ? "unchanged" : before === null ? "gained" : after === null ? "lost" : "renamed";
        if (change === "gained") {
            counts.gainedSupported++;
        } else if (change === "lost") {
            counts.lostSupported++;
        } else if (change === "renamed") {
            counts.changedSupported++;
        } else if (before !== null) {
            counts.stableSupported++;
        }
        const different = !isDeepStrictEqual(left, right);
        if (different) {
            counts.different++;
        } else {
            counts.same++;
        }
        if (left.map((row) => row.text).join(" ") !== right.map((row) => row.text).join(" ")) {
            counts.textChanges++;
        }
        const expected = other ? supported(other.rows[index]!.segments) : levels?.[index]?.level;
        if (expected) {
            for (const [side, name] of [
                ["left", before],
                ["right", after],
            ] as const) {
                if (!name) {
                    continue;
                }
                checks[side].compared++;
                if (name.normalize("NFC") !== expected.normalize("NFC")) {
                    checks[side].disagree++;
                }
            }
        }
        return { index, fromSec, change, different, left, right, ...(reference ? { expected } : {}) };
    });
    return {
        left: a.meeting,
        right: b.meeting,
        sourceRevision: a.revision,
        counts,
        ...(reference
            ? {
                  reference: {
                      ...(other
                          ? { kind: "meeting", meeting: other.meeting }
                          : {
                                kind: "levels",
                                warning:
                                    "Index-only channel proxy. Verify the source separately. It cannot certify who spoke.",
                            }),
                      ...checks,
                  },
              }
            : {}),
        lines,
    };
}
