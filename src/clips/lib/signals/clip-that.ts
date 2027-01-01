import { type ClipAsk, clipAsks } from "./clip-words";
import { round } from "./series";
import { ClipSignal, type SignalInput, type SignalSpan, type SpokenWord } from "./types";

/** He asks for the clip after it happened, so the moment lies in the half minute before his words. */
const BACK_SEC = 30;
/** Asked twice for one moment. */
const SAME_SEC = 20;
const READ_BY = ["scream", "shout", "laugh", "meeting", "quiet-after-loud"] as const;

function timeOf(words: readonly SpokenWord[], ask: ClipAsk) {
    return { fromSec: words[ask.index].fromSec, toSec: words[ask.index + ask.length - 1].toSec };
}

/** The streamer asks for a clip: "klipni to", "clip that". "Neklipujte" is no such moment, whatever else he says. */
export class ClipThatSignal extends ClipSignal {
    readonly id = "clip-that";
    readonly title = "He asks for a clip";
    readonly group = "voice";
    readonly reason = "said";
    readonly needs = ["words"] as const;
    readonly words = { noun: "wish for a clip", phrase: "he asks for a clip", none: "he never asks for a clip" };
    /** He says himself that it is one. Not measured yet: Twitch and Kick give no words, and nothing here transcribes. */
    override readonly weight = 9;
    override readonly after = READ_BY;

    measure({ words, clipPhrases, of }: SignalInput): SignalSpan[] {
        if (!words) {
            return [];
        }

        const found: SignalSpan[] = [];
        const moments = READ_BY.flatMap((id) => of(id));

        for (const ask of clipAsks(
            words.map((word) => word.text),
            clipPhrases
        ).filter((item) => item.kind === "ask")) {
            const said = timeOf(words, ask);
            const last = found.at(-1);

            if (last && said.fromSec - last.toSec < SAME_SEC) {
                continue;
            }

            const before = moments
                .filter((span) => span.peakSec <= said.fromSec && span.peakSec >= said.fromSec - BACK_SEC)
                .sort((a, b) => b.score * b.sure - a.score * a.sure)[0];
            found.push({
                fromSec: before?.fromSec ?? Math.max(0, said.fromSec - BACK_SEC / 2),
                toSec: said.toSec,
                peakSec: before?.peakSec ?? Math.max(0, said.fromSec - 8),
                score: round(Math.min(1, 0.75 + (before ? 0.25 * before.score : 0))),
                sure: before ? 0.9 : 0.7,
                say: before
                    ? `he asks for a clip ("${ask.text}"), and before it ${before.say}`
                    : `he asks for a clip ("${ask.text}")`,
            });
        }

        return found;
    }
}
