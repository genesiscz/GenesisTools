import type { VoiceSample } from "@genesiscz/utils/meetings/voice-library";
import type { FrozenLearning } from "./profile-view";

export type SampleCheck = (sample: VoiceSample) => string | undefined;
export interface LibraryPolicy {
    readonly needsJournal: boolean;
    readonly needsArchive: boolean;
    select(samples: VoiceSample[], meeting: string): VoiceSample[];
    validator(input: FrozenLearning): SampleCheck | undefined;
}
