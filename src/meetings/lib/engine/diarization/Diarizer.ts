import type { Seat } from "../../sound";
import type { PhysicalSpan, VerifiedPcm } from "../signal/VerifiedPcm";
import type { DetectionMemory } from "./KeptDetections";
import type { AnonymousTurn, TurnResult } from "./turns";
import type { VoiceBounds } from "./VoiceLinker";

export interface TurnModels {
    readonly segmentation: string;
    readonly embedding: string;
}

export interface TurnRequest {
    readonly pcm: VerifiedPcm;
    readonly lines: readonly AnonymousTurn[];
    readonly models: TurnModels;
    /** Read only by a diarizer that groups the whole recording at once. */
    readonly bounds?: VoiceBounds;
    /** Local replay only. A capture carries measured, anonymous turns, never an identity. */
    readonly capture?: import("./RecordingCapture").RecordingCapture;
    /** What the meeting already knows of its recordings: read before the detector starts, and it keeps a new one. */
    readonly kept?: DetectionMemory;
    /** Answer from `kept` alone and never start the detector: a recording that nobody heard yet is unavailable. */
    readonly heardOnly?: boolean;
    /** The side the recording is of, kept with its voices so another meeting compares side with side. */
    readonly seat?: Seat;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
}

/**
 * How long the detector may work on one recorded track. The work grows with the track, so the limit does too: on a Mac
 * at a load of 234 a track of 17 minutes took 28 s (1.7 s per recorded minute), and this gives 6 s per minute on top of
 * four minutes for the start. It ends a stuck worker; a slow one must not lose the voices of a long meeting.
 */
export function detectLimitMs(trackSeconds: number): number {
    return 240_000 + Math.ceil(trackSeconds) * 100;
}

/** One final voice of a whole-recording grouping: the mean of its local voices' unit vectors (the encoder of the
 * runtime's `embeddingDigest`), weighted by the exclusive speech each was cut from. Anonymous: it names nobody. */
export interface TurnVoice {
    readonly group: string;
    readonly vector: readonly number[];
    /** Exclusive speech behind the vector. */
    readonly seconds: number;
}

export type Detection = TurnResult & {
    /** Only a grouping that holds the vectors of its voices (`global`) returns them. */
    readonly voices?: readonly TurnVoice[];
    /** Number of native turns that ended past the clip and were bounded to it, or dropped. */
    readonly clippedEnds?: number;
    /** Additional exclusions on the physical sample clock. An absent observation does not establish clean speech. */
    readonly overlapWarnings?: readonly PhysicalSpan[];
    readonly runtime?: {
        readonly backend: string;
        readonly version: string;
        readonly nativeDigest: string;
        readonly embeddingDigest: string;
        readonly segmentationDigest: string;
        readonly settings: Readonly<Record<string, unknown>>;
    };
    readonly child?: { pid: number; cpuMicros?: number; maxRSS?: number; exit: number };
};

export interface Diarizer {
    readonly id: string;
    readonly needsProjection: boolean;
    detect(request: TurnRequest): Promise<Detection>;
}
