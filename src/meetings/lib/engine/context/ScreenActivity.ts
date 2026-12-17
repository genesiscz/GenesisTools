import { sha256Json } from "@genesiscz/utils/hash";
import { boxOverlap } from "@genesiscz/utils/macos/ocr-boxes";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { TimedScreenText } from "../../screen-timeline";

export interface ScreenSpeakerCue {
    index: number;
    person: string;
    observationGroup: string;
    bounded: boolean;
    frames: string;
}

const key = (name: string) => name.normalize("NFC").trim().toLowerCase();
function caption(text: string) {
    return (
        /^(?:now speaking|speaking|mluví|hovorí)\s*:\s*(.+)$/iu.exec(text.trim())?.[1] ??
        /^(.+?)\s+is speaking$/iu.exec(text.trim())?.[1]
    );
}

/** Stored text is untrusted. A repeated, explicitly marked activity caption can flag
 * a contradiction. It cannot grant an identity, add a second vote or change an owner.
 */
export function screenActivity(input: {
    names: readonly string[];
    transcript: readonly TranscriptEntry[];
    rows: readonly TimedScreenText[];
}): ScreenSpeakerCue[] {
    const people = Map.groupBy(input.names, key);
    const lines = new TranscriptLines(input.transcript);
    const observations = new Map<number, Array<{ person: string; row: TimedScreenText }>>();
    for (const row of input.rows) {
        if (row.confidence < 0.9 || !Number.isFinite(row.atSec) || !Number.isFinite(row.confidence)) {
            continue;
        }
        const label = caption(row.text);
        const matches = label && people.get(key(label));
        if (matches?.length !== 1) {
            continue;
        }
        const radius = row.clockUncertaintySec ?? 0;
        if (!Number.isFinite(radius) || radius < 0) {
            continue;
        }
        const hit = lines.entries.flatMap((_, i) => {
            const span = lines.span(i);
            return span && row.atSec - radius < span.toSec && row.atSec + radius >= span.fromSec ? [i] : [];
        });
        if (hit.length !== 1) {
            continue;
        }
        const index = hit[0]!,
            span = lines.span(index)!;
        if (row.atSec - radius < span.fromSec || row.atSec + radius >= span.toSec) {
            continue;
        }
        const at = observations.get(index) ?? [];
        at.push({ person: matches[0]!, row });
        observations.set(index, at);
    }

    const cues: ScreenSpeakerCue[] = [];
    for (const [index, entries] of observations) {
        const { row: origin, person } = entries[0]!;
        if (
            entries.some(
                ({ row, person: other }) =>
                    other !== person ||
                    row.displayId !== origin.displayId ||
                    row.observationGroup !== origin.observationGroup ||
                    row.layoutEpoch !== origin.layoutEpoch ||
                    boxOverlap(origin.bounds, row.bounds) < 0.5
            )
        ) {
            continue;
        }
        entries.sort((a, b) => a.row.atSec - b.row.atSec);
        for (const [i, { row }] of entries.entries()) {
            const prior = entries[i - 1]?.row;
            if (
                !prior ||
                prior.frameOrigin === row.frameOrigin ||
                prior.frame === row.frame ||
                row.atSec <= prior.atSec ||
                row.atSec - prior.atSec > 2
            ) {
                continue;
            }
            cues.push({
                index,
                person,
                observationGroup: row.observationGroup,
                bounded: prior.clockUncertaintySec !== null && row.clockUncertaintySec !== null,
                frames: sha256Json([
                    prior.frameOrigin,
                    row.frameOrigin,
                    row.layoutEpoch,
                    prior.atSec,
                    row.atSec,
                    row.bounds,
                ]),
            });
            break;
        }
    }
    return cues;
}
