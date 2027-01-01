import { sharedArea } from "./crop";
import { type Box, type FactOf, type FactsFile, factsOf } from "./facts";
import { isWebcam } from "./layout";

type WebcamFact = FactOf<"webcam-box">;

/** Two boxes that share this much of their area are one window. */
const SAME_WINDOW = 0.8;
/** A window that other clips of a recording may borrow was seen this long, and clearly. */
const SURE_SEC = 5;
const SURE_SCORE = 0.7;

/** The windows that clips of one recording show, the one that was seen longest first. */
export function windowsOf(files: readonly FactsFile[]): Box[] {
    const groups: Array<{ best: WebcamFact; seconds: number }> = [];

    for (const fact of files.flatMap((file) => factsOf(file, "webcam-box").filter(isWebcam))) {
        const group = groups.find((item) => sharedArea(item.best.box, fact.box) >= SAME_WINDOW);
        const seconds = fact.toSec - fact.fromSec;

        if (!group) {
            groups.push({ best: fact, seconds });
            continue;
        }

        group.seconds += seconds;

        if (fact.score > group.best.score) {
            group.best = fact;
        }
    }

    return groups
        .filter(({ best, seconds }) => seconds >= SURE_SEC && best.score >= SURE_SCORE)
        .sort((a, b) => b.seconds - a.seconds)
        .map(({ best }) => best.box);
}
