import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { type PieceClockMap, type TranscriptSpan, transcriptToSamples } from "../signal/clock";
import { containsSamples, type VerifiedPcm } from "../signal/VerifiedPcm";
import { alignTurns } from "./alignment";
import type { DetectedRoute } from "./DetectedRoute";

export function checkRouteClock(pcm: VerifiedPcm, clock: PieceClockMap) {
    const source = pcm.address;
    if (
        source.sourceRevision !== clock.sourceRevision ||
        source.pieceId !== clock.pieceId ||
        source.presentationId !== clock.presentationId ||
        source.sampleRate !== clock.sampleRate ||
        source.clockMapId !== clock.id ||
        !containsSamples(clock.covered, source)
    ) {
        throw new Error("The audio window does not belong to this recording clock");
    }
}

export function recordingRevision(record: MeetingRecord, meeting: SourceMeeting) {
    return sha256Json([record, meeting.sourceMeetingId, meeting.transcript]);
}

/** Private capability. Only exclusions can reach the publisher, never a speaker name or a print. */
export class RecordingEvidence {
    private constructor(
        private readonly input: string,
        readonly revision: string,
        private readonly exclusions: readonly TranscriptSpan[]
    ) {
        Object.freeze(this);
    }

    static bind({
        record,
        meeting,
        pcm,
        clock,
        route,
        model,
    }: {
        record: MeetingRecord;
        meeting: SourceMeeting;
        pcm: VerifiedPcm;
        clock: PieceClockMap;
        route: DetectedRoute;
        model: string;
    }) {
        checkRouteClock(pcm, clock);
        const view = route.view(pcm);
        const spans: TranscriptSpan[] = [];
        let addressed = 0;
        const first = clock.zeroSec + pcm.address.fromSample * clock.secPerSample;
        const last = clock.zeroSec + pcm.address.toSample * clock.secPerSample;
        for (const { startSec, endSec } of meeting.transcript) {
            if (startSec === undefined || endSec === undefined) {
                continue;
            }
            const line = { fromSec: startSec, toSec: endSec };
            const span = transcriptToSamples(clock, line);
            const complete = span && containsSamples(pcm.address, span);
            if (complete) {
                addressed++;
            }
            // Partial coverage cannot establish a speaker. A measured overlap in
            // the visible portion can still rule out an inferred owner.
            const visible = complete
                ? span
                : transcriptToSamples(clock, {
                      fromSec: Math.max(first, startSec),
                      toSec: Math.min(last, endSec),
                  });
            if (!visible || !containsSamples(pcm.address, visible)) {
                continue;
            }
            const warning = view.overlapWarnings.some(
                (w) => w.fromSample < visible.toSample && visible.fromSample < w.toSample
            );
            if (
                warning ||
                (complete && alignTurns({ line: { ...span, words: [] }, turns: view.result.turns, masks: [] }).mixed)
            ) {
                spans.push(Object.freeze(line));
            }
        }
        if (!addressed || !model.trim()) {
            throw new Error("No complete transcript line or model identity for this recording window");
        }
        const input = recordingRevision(record, meeting);
        return new RecordingEvidence(
            input,
            sha256Json([input, pcm.address, view.backend, model, view.result.turns, view.overlapWarnings]),
            Object.freeze(spans)
        );
    }

    forMeeting(record: MeetingRecord, meeting: SourceMeeting) {
        if (this.input !== recordingRevision(record, meeting)) {
            throw new Error("Speaker evidence belongs to a different meeting revision");
        }
        return this.exclusions;
    }
}
