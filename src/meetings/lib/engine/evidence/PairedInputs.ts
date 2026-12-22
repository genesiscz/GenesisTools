import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { channelFor, speakingStateFor } from "../../speaker-eligibility";
import type { Hearing } from "../input/RecordingObservations";
import { persistent } from "./RecordingSupport";

interface Observation {
    name: string;
    heard: Hearing;
}

function consistent(rows: Observation[]) {
    const groups = Map.groupBy(rows, (row) => row.heard.group);
    if (groups.size !== 1) {
        return;
    }
    const people = Map.groupBy(rows, (row) => row.name);
    for (const [name, observations] of people) {
        if (observations.length >= 0.95 * rows.length && persistent(observations.map((row) => row.heard))) {
            return { name, observations };
        }
    }
}

/** Two different accounts must be observed speaking on opposite channels.
 * This only permits a fresh local activity observation, never identification by elimination. */
export class PairedInputs {
    private readonly mic = new Map<number, string>();
    constructor({
        record,
        lines,
        hearings,
        ignored,
    }: {
        record: MeetingRecord;
        lines: readonly LineEvidence[];
        hearings: readonly Hearing[];
        ignored: ReadonlySet<number>;
    }) {
        const people = record.participants;
        if (
            people.length !== 2 ||
            record.recordedBy ||
            record.seats ||
            record.join ||
            record.speakers.assignments?.length ||
            people.some((p) => p.self || !p.from.includes("platform-roster")) ||
            record.items.some((i) => i.kind === "speaker-range" && (i.decision || i.status === "confirmed"))
        ) {
            return;
        }
        const byIndex = new Map(lines.map((row) => [row.index, row]));
        const local: Observation[] = [],
            remote: Observation[] = [];
        for (const heard of hearings) {
            const line = byIndex.get(heard.index);
            if (
                !line ||
                ignored.has(heard.index) ||
                line.tie ||
                !heard.verified ||
                heard.kind !== "single" ||
                !heard.group ||
                heard.fromSec !== line.startSec ||
                heard.toSec !== line.endSec ||
                heard.samples < 16000 ||
                heard.share < 0.8 ||
                heard.opposite !== "clear" ||
                line.echoOfCall === undefined ||
                line.echoOfCall > 0.1 ||
                (line.echo ?? 0) >= 0.5
            ) {
                continue;
            }
            const channel = channelFor(line);
            const mic = heard.side === "mic";
            if (
                channel.side !== heard.side ||
                !channel.strong ||
                channel.source !== "both" ||
                ![line.energyMicRaw, line.energyMic, line.micShare].every(
                    (value) => value !== undefined && (mic ? value >= 0.9 : value <= 0.1)
                )
            ) {
                continue;
            }
            const activity = speakingStateFor(line);
            if (activity.kind !== "speaking" || activity.names.length !== 1) {
                continue;
            }
            const matches = people.filter((p) => sameName(p.name, activity.names[0]!));
            const name = matches[0]?.name;
            if (
                matches.length !== 1 ||
                !name ||
                line.muted?.some((p) => sameName(p, name)) ||
                (line.present && !line.present.some((p) => sameName(p, name)))
            ) {
                continue;
            }
            (mic ? local : remote).push({ name, heard });
        }
        const near = consistent(local),
            far = consistent(remote);
        if (!near || !far || sameName(near.name, far.name)) {
            return;
        }
        for (const row of near.observations) {
            this.mic.set(row.heard.index, near.name);
        }
    }

    localAt(index: number) {
        return this.mic.get(index);
    }
}
