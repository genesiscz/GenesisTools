import type { MeetingEvidence, SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { type Presence, sameName } from "@genesiscz/utils/transcribe/speakers";

export interface IndicatorGap {
    fromSec: number;
    toSec: number;
    reason: string;
}
export interface LabelPrehistory {
    label: string;
    firstOwnIndicatorSec?: number;
    firstJoinSec?: number;
    fromSec?: number;
    toSec?: number;
    lines: number;
}

interface IndicatorInputs {
    meeting: SourceMeeting;
    evidence: MeetingEvidence | null;
    presence?: Presence[];
}

export function indicatorGaps(options: IndicatorInputs): IndicatorGap[] {
    const readings = options.evidence?.speaking ?? [];
    const addressed = new TranscriptLines(options.meeting.transcript);
    const timed = options.meeting.transcript.flatMap((entry, index) =>
        entry.startSec === undefined
            ? []
            : [{ entry, startSec: entry.startSec, endSec: addressed.end(index) ?? entry.startSec }]
    );
    const end = Math.max(0, ...timed.map((line) => line.endSec));
    const observations = readings
        .filter((reading) => reading.speaking.length || reading.muted?.length)
        .map((reading) => reading.tSec)
        .sort((a, b) => a - b);
    const boundaries = [...new Set([0, ...observations, end])];
    const gaps: IndicatorGap[] = [];
    for (let index = 1; index < boundaries.length; index++) {
        const fromSec = boundaries[index - 1]!;
        const toSec = boundaries[index]!;
        if (
            toSec - fromSec >= 60 &&
            timed.some((line) => line.startSec >= fromSec && line.startSec < toSec && line.entry.text.trim())
        ) {
            gaps.push({ fromSec, toSec, reason: "no speaking or muted indicator observation" });
        }
    }
    return gaps;
}

/** One gap's own line: the one `--verbose` lists, and the whole warning when a meeting has a single gap. */
export function indicatorGapLine(gap: IndicatorGap): string {
    return `The meeting app did not show who was speaking from ${formatClock(gap.fromSec)} to ${formatClock(gap.toSec)}, so names there come from the sound and the words only.`;
}

/**
 * The gaps of a suggestion pass as one warning, so each run does not print the same list again: one gap keeps its
 * own line, more gaps give their count and the longest one.
 */
export function indicatorGapSummary(gaps: readonly IndicatorGap[]): string | undefined {
    const [first] = gaps;

    if (!first) {
        return undefined;
    }

    if (gaps.length === 1) {
        return indicatorGapLine(first);
    }

    const longest = gaps.reduce((a, b) => (b.toSec - b.fromSec > a.toSec - a.fromSec ? b : a), first);
    return `The meeting app did not show who was speaking in ${gaps.length} stretches, the longest ${formatClock(longest.toSec - longest.fromSec)} from ${formatClock(longest.fromSec)}, so names there come from the sound and the words only (--verbose or evidence --raw lists them).`;
}

export function indicatorLabels(options: IndicatorInputs): LabelPrehistory[] {
    const readings = options.evidence?.speaking ?? [];
    return options.meeting.speakers
        .filter((speaker) => speaker.origin === "platform")
        .map((speaker): LabelPrehistory => {
            const firstOwnIndicatorSec = readings
                .filter((reading) => reading.speaking.some((name) => sameName(name, speaker.name)))
                .map((reading) => reading.tSec)
                .sort((a, b) => a - b)[0];
            const firstJoinSec = options.presence
                ?.filter((stay) => sameName(stay.name, speaker.name))
                .map((stay) => stay.fromSec)
                .sort((a, b) => a - b)[0];
            const boundary = Math.min(firstOwnIndicatorSec ?? Infinity, firstJoinSec ?? Infinity);
            const early = Number.isFinite(boundary)
                ? options.meeting.transcript.filter(
                      (line) =>
                          line.startSec !== undefined &&
                          line.startSec < boundary &&
                          sameName(line.speaker, speaker.name)
                  )
                : [];
            return {
                label: speaker.name,
                firstOwnIndicatorSec,
                firstJoinSec,
                lines: early.length,
                ...(early.length >= 10 ? { fromSec: early[0]!.startSec, toSec: early.at(-1)!.startSec } : {}),
            };
        });
}

/** Empty readings give no indicator evidence, including when the people panel is hidden. */
export function indicatorFacts(options: IndicatorInputs): {
    gaps: IndicatorGap[];
    labels: LabelPrehistory[];
    people: string[];
} {
    const readings = options.evidence?.speaking ?? [];
    return {
        gaps: indicatorGaps(options),
        labels: indicatorLabels(options),
        people: [...new Set(readings.flatMap((reading) => [...reading.speaking, ...(reading.muted ?? [])]))],
    };
}
