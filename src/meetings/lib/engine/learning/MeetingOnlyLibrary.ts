import type { VoiceSample } from "@genesiscz/utils/meetings/voice-library";
import { CurrentLibrary } from "./CurrentLibrary";

export class MeetingOnlyLibrary extends CurrentLibrary {
    readonly needsArchive = true;
    select(samples: VoiceSample[], meeting: string) {
        return samples.filter((sample) => sample.source.rootMeeting === meeting);
    }
}
