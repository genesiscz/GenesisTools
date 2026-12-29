import { openProject } from "@app/recorder/lib/edit";
import { applyEdit } from "@app/recorder/lib/movie-client";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { captionsAfterCut, lastStepCuts } from "./captions-after-cut";
import { onClip } from "./clip-line";
import { proposeForMovie } from "./clip-proposals";
import { commitOps, openClip } from "./clip-state";
import { readFacts } from "./facts";
import { correctWords } from "./recorrect";
import { seamOps } from "./seams";

/** Writes operations as one step of the clip, so an undo past them still knows every choice that was made before. */
export const writeOps = (movie: string, ops: readonly EditOp[], say: string): Promise<string[]> =>
    onClip(movie, () => writeNow(movie, ops, say));

async function writeNow(movie: string, ops: readonly EditOp[], say: string): Promise<string[]> {
    // A corrected word goes into every effect that shows it, also when it comes as a plain operation.
    if (ops.some((op) => op.op === "fixLine" || op.op === "unfixLine")) {
        return (await correctWords(movie, ops, { say })).warnings;
    }

    // A clip that no scan has seen has no list of steps to write a name into.
    if (!readFacts(movie)) {
        const splits = await seamOps((await openProject(movie)).project, ops);
        return (await applyEdit(movie, [...ops, ...splits])).warnings ?? [];
    }

    const warnings = await commitOps(await openClip(movie), ops, say);

    if (lastStepCuts(movie)) {
        await captionsAfterCut(movie);
    }

    await proposeForMovie(movie);
    return warnings;
}
