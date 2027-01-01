import { clippedWords, countOf, groupViewerClips, VIEWER_FULL_SCORE, viewerScore } from "../viewer-moments";
import { round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Viewers made a clip of it. It is the best answer there is, and it comes only days after the stream. */
export class ViewersClippedSignal extends ClipSignal {
    readonly id = "viewers-clipped";
    readonly title = "Viewers clipped it";
    readonly group = "chat";
    readonly reason = "viewers";
    readonly needs = ["viewers"] as const;
    readonly words = { noun: "clip of a viewer", phrase: "viewers made a clip of it", none: "no viewer made a clip" };

    measure({ viewers }: SignalInput): SignalSpan[] {
        const clips = (viewers ?? []).map(({ title, views, fromSec, toSec, maker }) => ({
            title,
            views,
            maker,
            atSec: fromSec,
            durationSec: toSec - fromSec,
        }));
        return groupViewerClips(clips).map(({ clips: own, fromSec, toSec, peakSec }) => ({
            fromSec: Math.max(0, fromSec),
            toSec,
            peakSec,
            score: round(Math.min(1, viewerScore(own) / VIEWER_FULL_SCORE)),
            sure: 1,
            ...countOf(own),
            say: clippedWords(own),
        }));
    }
}
