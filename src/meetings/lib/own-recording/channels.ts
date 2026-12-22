import type { EvidenceSpan } from "@genesiscz/utils/meetings/sources";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";
import type { SoundTrack } from "../sound";

export interface OwnChannels {
    segments: EvidenceSegment[];
    coverage: EvidenceSpan[];
    detector: string;
}

/**
 * Speech on our own tracks, on the transcript clock. Reads the saved measurement; never measures.
 * Stub: nothing measures the tracks yet, so there is never a saved measurement.
 */
export function readOwnChannels(_folder: string, _tracks: readonly SoundTrack[]): OwnChannels | undefined {
    return undefined;
}
