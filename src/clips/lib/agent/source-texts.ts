import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { type Box, type FactsFile, factsOf } from "../facts";
import { shownIn, viewsAt } from "./views";

export interface SourceText {
    text: string;
    /** Where it stands in the finished picture. */
    box: Box;
    /** When the source shows it, in seconds of the clip: it is read once a second. */
    fromSec: number;
    toSec: number;
}

/** A line of which less is seen is a rest at the edge, and no text to keep free. */
const LEAST_SEEN = 0.3;
const LEAST_LETTERS = 4;

/** What the stream and the game themselves show as text in a part of the clip: an address, a name, a menu. */
export function sourceTextsIn(
    project: EditProject,
    facts: FactsFile,
    { fromSec, toSec }: { fromSec: number; toSec: number }
): SourceText[] {
    return factsOf(facts, "screen-text")
        .filter((line) => line.atSec < toSec && (line.toSec ?? line.atSec) + 1 > fromSec)
        .filter((line) => line.text.replace(/[^\p{L}\p{N}]/gu, "").length >= LEAST_LETTERS)
        .flatMap((line) => {
            const sec = Math.min(toSec, Math.max(fromSec, line.atSec)) + 0.05;
            return shownIn(viewsAt(project, sec), line.box)
                .filter(({ across, down }) => across > LEAST_SEEN && down > LEAST_SEEN)
                .map(({ box }) => ({
                    text: line.text,
                    box,
                    fromSec: line.atSec,
                    toSec: (line.toSec ?? line.atSec) + 1,
                }));
        });
}
