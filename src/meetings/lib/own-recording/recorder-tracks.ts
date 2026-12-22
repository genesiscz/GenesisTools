import { meetingSound, readAudioRows, readSoundClock, type SoundTrack } from "../sound";

/** Our tracks alone: another source's sound needs a probe of its file, and nothing here reads it. */
export function recorderTracksOf(folder: string, timelineZeroMs: number): readonly SoundTrack[] {
    const clock = readSoundClock(folder);
    return meetingSound({
        folder,
        timelineZeroMs,
        rows: readAudioRows(folder),
        ...(clock ? { clock } : {}),
        tracks: "best",
    }).tracks;
}
