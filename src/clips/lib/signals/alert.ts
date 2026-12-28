import { foldText } from "../screen-words";
import { screenLines } from "./screen-lines";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** Words of an alert of the stream, in Czech, Slovak and English, without accents. */
const ALERT =
    /(diky|dekuj|dakuj|thank).{0,40}(sub|donat|follow|raid|gift|cheer|bits|mesic|mesiac)|novejch? ?sub|new ?sub|just ?subscribed|gifted|daroval|donated|poslal|zaslal|raid(ed|uje)|hype ?train/;
/** A goal that stands there all night is no alert: "DNEŠNÍ SUBGOAL: 77 / 100", "Top Donate: ...". */
const STANDS_LONG = 40;
const GOAL = /goal|top ?donat|cil/;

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
                  .filter(({ text, fromSec, toSec }) => {
                      const words = text
                          .normalize("NFD")
                          .replace(/\p{Diacritic}/gu, "")
                          .toLowerCase();
                      return toSec - fromSec < STANDS_LONG && ALERT.test(words) && !GOAL.test(foldText(text));
                  })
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
