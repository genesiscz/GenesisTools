import type { PhysicalSpan, VerifiedPcm } from "../signal/VerifiedPcm";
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
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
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
    /** Number of native frame centres clipped to the verified endpoint. */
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
