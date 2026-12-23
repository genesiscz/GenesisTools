import { existsSync } from "node:fs";
import { join } from "node:path";
import { AUDIO_INDEX } from "../sound";
import { CALL_READINGS_FILE } from "./readings";

/**
 * The measured speech of our own tracks (`readOwnChannels`): a cache. Speech and echo are in the seconds of each file, so
 * a corrected clock needs no new run.
 */
export const OWN_CHANNELS_FILE = join("evidence", "own-channels.json");
/** The words made from our own tracks (`readOwnWords`). */
export const OWN_TRANSCRIPT_FILE = "own-transcript.json";

/** Whether the Meetings recorder left something in this meeting's folder: its tracks, or its reads of the call. */
export function hasOwnRecording(folder: string): boolean {
    return [AUDIO_INDEX, CALL_READINGS_FILE].some((name) => existsSync(join(folder, name)));
}
