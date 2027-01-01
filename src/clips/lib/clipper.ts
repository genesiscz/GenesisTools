import type { Clip } from "./clip";
import { recordingIdOf } from "./clip-name";
import { clipsDir } from "./paths";
import { changeStreamerMemory, readStreamerMemory } from "./streamer-memory";
import { savedViewerClips } from "./viewer-clips";

/** A viewer's clip shows the same moment when at least so much of it lies in ours. */
const SAME_SHARE = 0.5;

/**
 * The name of the viewer who made a clip of this moment, as the site writes it. Of several the one whose clip most
 * people saw. Null: nobody clipped it, the site named nobody, or the channel shows no names of viewers.
 */
export function clipperOf(clip: Pick<Clip, "clippedBy" | "candidateId" | "streamer" | "source">): string | null {
    if (clip.streamer && !showsClippers(clip.streamer)) {
        return null;
    }

    if (clip.clippedBy) {
        return clip.clippedBy;
    }

    const recording = recordingIdOf(clip);
    const { fromSec, toSec } = clip.source;
    const [best] = (recording ? (savedViewerClips(clipsDir("vods", recording)) ?? []) : [])
        .filter((other) => {
            const shared = Math.min(other.toSec, toSec) - Math.max(other.fromSec, fromSec);
            return other.by !== null && shared >= SAME_SHARE * (other.toSec - other.fromSec);
        })
        .sort((a, b) => b.views - a.views);
    return best?.by ?? null;
}

/** Whether a video may name the viewers who clipped this streamer. His channel can say no. */
export const showsClippers = (streamer: string): boolean => readStreamerMemory(streamer).clippers === "named";

export function showClippers(streamer: string, shown: boolean): void {
    changeStreamerMemory(streamer, () => ({ clippers: shown ? "named" : "never" }));
}
