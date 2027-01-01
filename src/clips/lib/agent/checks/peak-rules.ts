import { signalIds, signalSource } from "../../conditions/signal-adapters";
import { clipSecondAt, lengthOf, playingsOf, playsAt } from "../clock";
import type { Evidence } from "./evidence";
import type { Finding } from "./finding";

/** What a viewer stays for: a reaction of the streamer, or of his chat. */
const REACTIONS: ReadonlySet<string> = new Set([
    ...["laugh", "shoulder-shake", "shout", "scream", "cheer", "gasp", "cry", "loud", "voice-jump"],
    ...["mouth", "mouth-shock", "arms-up", "fall-back", "jump"],
    ...["chat", "chat-spike", "clip-that", "viewers-clipped"],
]);
const LEAST = 0.3;
/** A reaction needs a breath after it. From here on the clip only runs out. */
const MOST_AFTER_SEC = 7;

/**
 * Whether the finished clip has a peak, and whether it ends soon after it. A tool cannot say what is funny. It can say
 * that nobody laughs, shouts or gets loud, or that the best moment is long over when the clip ends.
 */
export function peak(evidence: Evidence): Finding[] {
    const { facts, project } = evidence;

    if (!facts) {
        return [];
    }

    const peaks = signalIds(facts)
        .filter((id) => REACTIONS.has(id))
        .flatMap((id) => signalSource(id).spans(facts))
        .filter((span) => span.score >= LEAST)
        .flatMap(({ fromSec, toSec, say }) => {
            const plays = playsAt(project, toSec) ?? playsAt(project, toSec - 0.5);

            if (plays !== null) {
                return [{ plays, toSec, say }];
            }

            // A trim took its end: what still plays of it is the last that a viewer gets of it.
            const [last] = playingsOf(project, fromSec, toSec).sort((a, b) => b.toSec - a.toSec);
            return last ? [{ plays: last.toSec, toSec: clipSecondAt(project, last.toSec - 0.001), say }] : [];
        })
        .sort((a, b) => b.plays - a.plays);
    const length = lengthOf(project);
    const [last] = peaks;

    if (!last) {
        return [
            {
                rule: "no-peak",
                playsSec: length / 2,
                sees: "Nobody laughs, shouts or gets loud in this clip, so nothing tells a viewer what to stay for",
                weight: "taste",
                advice: "Say in one sentence what the clip is about. When you can, write it as a text at the start; else take another moment",
            },
        ];
    }

    const after = length - last.plays;
    return after > MOST_AFTER_SEC
        ? [
              {
                  rule: "long-end",
                  playsSec: last.plays,
                  sees: `The last reaction is over at ${last.toSec.toFixed(1)} s, and the clip goes on for ${Math.round(after)} s after it`,
                  weight: "taste",
                  advice: `End it a second or two later: trim({ to: ${(last.toSec + 1.5).toFixed(1)} }), unless the picture itself still tells something`,
              },
          ]
        : [];
}
