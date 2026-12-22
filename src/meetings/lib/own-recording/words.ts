import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";

export interface OwnWords {
    transcript: TranscriptEntry[];
    model: string;
    madeAt: string;
}

/** The words made from our own tracks. Stub: nothing makes them yet, so no recording has any. */
export function readOwnWords(_folder: string): OwnWords | undefined {
    return undefined;
}
