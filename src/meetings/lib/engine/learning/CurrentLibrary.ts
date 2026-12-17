import type { VoiceSample } from "@genesiscz/utils/meetings/voice-library";
import type { LibraryPolicy, SampleCheck } from "./LibraryPolicy";
import type { FrozenLearning } from "./profile-view";

export class CurrentLibrary implements LibraryPolicy {
    readonly needsJournal: boolean = false;
    readonly needsArchive: boolean = false;
    select(samples: VoiceSample[], _meeting: string) {
        return samples;
    }
    validator(_input: FrozenLearning): SampleCheck | undefined {
        return undefined;
    }
}
