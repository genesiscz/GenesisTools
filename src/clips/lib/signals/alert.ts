import { screenLines } from "./screen-lines";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Words of an alert of the stream, in Czech, Slovak and English, without accents. */
const ALERT =
    /(diky|dekuj|dakuj|thank).{0,40}(sub|donat|follow|raid|gift|cheer|bits|mesic|mesiac)|novejch? ?sub|new ?sub|just ?subscribed|gifted|daroval|donated|poslal|zaslal|raid(ed|uje)|hype ?train/;
/** A goal that stands there all night is no alert: "DNEŠNÍ SUBGOAL: 77 / 100", "Top Donate: ...". */
const STANDS_LONG = 40;
// Whole words at their end or start, because the line names a viewer: "Cecil" and "Goalie" are no goal.
const GOAL = /goals?(?![a-z])|(?<![a-z])(top ?donat|cil(e|i|u|em)?(?![a-z]))/;

/** One reading of a line: the first one can be the misread one, so every reading is asked. */
function isAlert(text: string): boolean {
    const words = text
        .normalize("NFD")
        .replace(/\p{Diacritic}/gu, "")
        .toLowerCase();
    return ALERT.test(words) && !GOAL.test(words);
}

/** An alert of a donation or a sub shows on the screen. */
export class AlertSignal extends ClipSignal {
    readonly id = "alert";
    readonly title = "Alerts of the stream";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["screen"] as const;
    readonly words = { noun: "alert", phrase: "an alert of a donation or a sub shows", none: "no alert shows" };
    override readonly offBecause =
        "none of its two hits was a new alert: streams keep the last one on the screen all evening";

    measure({ picture }: SignalInput): SignalSpan[] {
        return picture
            ? screenLines(picture)
                  .filter(({ texts, fromSec, toSec }) => toSec - fromSec < STANDS_LONG && texts.some(isAlert))
                  .map(({ fromSec, toSec, readings }) => ({
                      fromSec,
                      toSec: Math.max(toSec, fromSec + 1),
                      peakSec: fromSec,
                      score: 0.5,
                      sure: readings > 1 ? 0.8 : 0.65,
                      // The line names a viewer, and no name of a viewer leaves this file.
                      say: "an alert of a donation or a sub shows",
                  }))
            : [];
    }
}
