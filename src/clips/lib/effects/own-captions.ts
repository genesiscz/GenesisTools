import { burnedCaptions } from "../burned-captions";
import { type Built, ClipEffect } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment } from "../conditions";
import { defineParams, type ValuesOf } from "../params";

const PARAMS = defineParams([
    {
        id: "are-captions",
        label: "These lines are captions",
        kind: "switch",
        default: true,
        main: true,
        help: "Switch it off when they are something else: then the clip can get captions of its own",
    },
]);

const lines = defineFact<number>({
    id: "burned-captions",
    phrase: "the source shows captions in its picture",
    none: "the source shows no captions of its own",
    find({ facts }) {
        const found = burnedCaptions(facts);
        const [first] = found;
        const last = found.at(-1);
        return first && last
            ? [
                  {
                      fromSec: first.atSec,
                      toSec: Math.max(last.atSec, first.atSec + 0.5),
                      peakSec: first.atSec,
                      score: 1,
                      sure: 1,
                      say: `the picture has its own (${found.length} lines of text between ${clockAt(first.atSec)} and ${clockAt(last.atSec)})`,
                      data: found.length,
                  },
              ]
            : [];
    },
});

/** Says why the clip gets no captions of ours, so that nobody looks for a fault. */
export class OwnCaptions extends ClipEffect<typeof PARAMS> {
    readonly id = "own-captions";
    readonly title = "The source has captions";
    readonly about = "Names it when the source shows captions in its picture. Then no second row is proposed.";
    readonly group = "guards";
    readonly worth = 1;
    readonly guard = true;
    readonly params = PARAMS;
    readonly when = lines;

    build(_moment: Moment, own: ValuesOf<typeof PARAMS>): Built {
        return own["are-captions"]
            ? { ops: [], does: "Add no captions" }
            : { ops: [], does: "", reason: "You said that these lines are no captions, so the clip can get its own." };
    }
}

export const ownCaptions = new OwnCaptions();
