import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { channelFor } from "../../speaker-eligibility";
import type { Hearing } from "../input/RecordingObservations";

interface SupportRequest {
    record: MeetingRecord;
    lines: readonly LineEvidence[];
    heard: readonly Hearing[];
}

export interface RecordingSupport {
    person: string;
    observation: Hearing;
    basis: "personal-input" | "continuation";
}

/** Give independent, non-overlapping passages one vote each. Never infer ownership from a short visit. */
export function persistent(rows: readonly Hearing[]) {
    const byEnd = rows.toSorted((a, b) => a.toSec - b.toSec);
    // A long passage can overlap the short ones that satisfy both limits, so every passage gets to be the first.
    return byEnd.some((first) => {
        let through = first.toSec;
        let count = 1;
        for (const row of byEnd) {
            if (row.fromSec < through) {
                continue;
            }

            // Seven taken at the earliest possible ends: any later passage can be the eighth and close the span.
            if (count === 7) {
                if (row.toSec - first.fromSec >= 60) {
                    return true;
                }

                continue;
            }

            through = row.toSec;
            count++;
        }
        return false;
    });
}

function cleanLocal(line: LineEvidence, { minimumSegment = 0.95, minimumEnergy = 0.9 } = {}) {
    return (
        !line.tie &&
        !line.liveName &&
        line.micShare !== undefined &&
        line.micShare >= minimumSegment &&
        line.energyMic !== undefined &&
        line.energyMic >= minimumEnergy &&
        line.energyMicRaw !== undefined &&
        line.energyMicRaw >= minimumEnergy &&
        line.echoOfCall !== undefined &&
        line.echoOfCall <= 0.1 &&
        (line.echo ?? 0) < 0.5
    );
}

/** Corroboration of a pre-existing, high-ranking personal-microphone hypothesis.
 * Never a declaration of occupancy, a new identity, or a reason to enroll a voice.
 */
export function supportForRecord({ record, lines, heard }: SupportRequest) {
    const support = new Map<number, RecordingSupport>();
    const owners = record.participants.filter((p) => p.self);
    const owner = owners[0];
    if (
        !owner ||
        owners.length !== 1 ||
        !owner.from.includes("platform-roster") ||
        record.recordedBy ||
        record.seats ||
        record.join ||
        record.speakers.assignments?.length ||
        record.items.some(
            (i) =>
                i.kind === "speaker-range" &&
                i.status === "confirmed" &&
                (i.voices || i.segments || (i.speaker && !sameName(i.speaker, owner.name)))
        )
    ) {
        return support;
    }
    // A room recording and an unverified single channel must not turn into a personal microphone.
    const remote = lines.filter((line) => {
        const route = channelFor(line);
        return route.side === "call" && route.strong && route.source === "both";
    });
    if (remote.length < 3 || remote.at(-1)!.endSec - remote[0]!.startSec < 15) {
        return support;
    }
    const source = new Map(lines.map((line) => [line.index, line]));
    const mic = heard.filter((row) => {
        const line = source.get(row.index);
        return (
            line &&
            line.startSec === row.fromSec &&
            line.endSec === row.toSec &&
            row.side === "mic" &&
            row.verified &&
            row.kind === "single" &&
            row.group &&
            row.samples >= 12000 &&
            cleanLocal(line, { minimumSegment: 0.8, minimumEnergy: 0.8 })
        );
    });
    // A continuation can consume an existing anchor but cannot become one.
    // Speech on the other input at the same time is never proof of who owns the microphone.
    const anchors = mic.filter(
        (row) => row.samples >= 16000 && row.opposite !== "speech" && cleanLocal(source.get(row.index)!)
    );
    const groups = Map.groupBy(anchors, (row) => row.group!);
    const contenders = [...groups.values()].filter((rows) => rows[0]!.seconds >= 30 && persistent(rows));
    if (contenders.length !== 1) {
        return support;
    }
    const dominant = contenders[0]!;
    if (dominant[0]!.share < 0.8) {
        return support;
    }
    // Even a second voice that falls short of the anchor standard blocks extension.
    const another = [...Map.groupBy(mic, (row) => row.group!).values()].some(
        (rows) => rows[0]!.group !== dominant[0]!.group && persistent(rows)
    );
    if (!another) {
        for (const row of mic) {
            if (row.group === dominant[0]!.group && (row.opposite === "clear" || row.opposite === "edge")) {
                support.set(row.index, { person: owner.name, observation: row, basis: "continuation" });
            }
        }
    }
    for (const row of dominant) {
        support.set(row.index, { person: owner.name, observation: row, basis: "personal-input" });
    }
    return support;
}
