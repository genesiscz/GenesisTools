import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import type { SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { profiler } from "@genesiscz/utils/profile";
import { DetectedRoute } from "../engine/diarization/DetectedRoute";
import { checkRouteClock, RecordingEvidence, recordingRevision } from "../engine/diarization/RecordingEvidence";
import { type PieceClockMap, transcriptToSamples } from "../engine/signal/clock";
import { containsSamples, type VerifiedPcm } from "../engine/signal/VerifiedPcm";
import { BoundDiarizer } from "./BoundDiarizer";
import type { Compute, Profile, Submission } from "./contract";

interface Binding {
    pcm: VerifiedPcm;
    clock: PieceClockMap;
    profile: Profile;
    compute: Compute;
    onMeasured?: (measurement: { outcome: string; elapsedMs: number }) => void;
}

/** A trusted device can attach a single, bounded check to finish. An RPC caller cannot. */
export class TurnCheck {
    readonly revision: string;
    private readonly target: string;
    private readonly binding: Binding;

    constructor({
        record,
        meeting,
        pcm,
        clock,
        profile,
        compute,
        onMeasured,
    }: Binding & { record: MeetingRecord; meeting: SourceMeeting }) {
        checkRouteClock(pcm, clock);
        if (
            profile.kind !== "turns" ||
            !meeting.transcript.some(({ startSec, endSec }) => {
                if (startSec === undefined || endSec === undefined) {
                    return false;
                }
                const span = transcriptToSamples(clock, { fromSec: startSec, toSec: endSec });
                return span && containsSamples(pcm.address, span);
            })
        ) {
            throw new Error("The selected window needs a turn model and at least one complete transcript line");
        }
        this.target = recordingRevision(record, meeting);
        this.revision = sha256Json(["turn-check/1", this.target, pcm.address, clock, profile]);
        this.binding = { pcm, clock: structuredClone(clock), profile: structuredClone(profile), compute, onMeasured };
    }

    async forMeeting(
        record: MeetingRecord,
        meeting: SourceMeeting,
        signal?: AbortSignal,
        child?: Pick<Submission, "intent" | "createdMs">
    ) {
        signal?.throwIfAborted();
        if (this.target !== recordingRevision(record, meeting)) {
            throw new Error("Turn check belongs to a different meeting revision");
        }
        const { pcm, profile, clock, onMeasured } = this.binding;
        const detector = new BoundDiarizer(this.binding, child);
        const start = performance.now();
        const route = await profiler.scope("meetings-suggest").measureAsync("harness", () =>
            DetectedRoute.detect(detector, {
                pcm,
                models: { embedding: "", segmentation: "" },
                lines: [],
                timeoutMs: 10000,
                signal,
            })
        );
        signal?.throwIfAborted();
        const evidence = RecordingEvidence.bind({ record, meeting, pcm, clock, route, model: sha256Json(profile) });
        onMeasured?.({ outcome: sha256Json(route.result), elapsedMs: performance.now() - start });
        return evidence.forMeeting(record, meeting);
    }
}
