import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { screenPauses } from "./recording-pauses";
import { type LostSound, lostSound } from "./sound-loss";
import { voiceReadiness } from "./voice-readiness";

/** What `show` says about a meeting beside its record: read from the files around it, stored nowhere. */
export interface ShowFacts {
    /** Seconds of sound the recorder lost, per source that lost any. */
    lostSound?: LostSound;
}

export function showFacts(record: MeetingRecord, store: MeetingStore): ShowFacts {
    const lost = lostSound(store.folder(record.id));
    return { ...(Object.keys(lost).length ? { lostSound: lost } : {}) };
}

/** `tools meetings show <meeting> --json`, and `meetings.show` in the REPL. */
export function showJson(record: MeetingRecord, store: MeetingStore) {
    const pauses = screenPauses(record.recording, Date.now());
    return {
        ...record,
        voice: voiceReadiness(record),
        ...(pauses.length ? { screenPauses: pauses } : {}),
        ...showFacts(record, store),
    };
}
