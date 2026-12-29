import { existsSync } from "node:fs";
import { FRAME_FORMATS, formatNamed } from "@genesiscz/utils/recording-editor/formats";
import type { Clip } from "../clip";
import type { ClipState, Plan } from "../clip-state";
import { inFace, throughFace } from "../compilation/face-steps";
import { renewWords } from "../compilation/face-words";
import { faceEditPath } from "../paths";
import { type Changed, change } from "../tune";

/**
 * What is hidden in the voice is one thing in every shape of a clip, so it is always a step of the clip itself. A shape has
 * captions of its own when somebody chose them there, and those are written again: nobody may read there what nobody hears.
 */
export async function inEveryShape(
    { clip, format }: { clip: Clip; format?: string },
    plan: (state: ClipState) => Plan
): Promise<Changed> {
    const work = (movie: string) => change(movie, plan);
    const answer = await (format ? throughFace(clip, formatNamed(format), work) : work(clip.movie));

    // The shape that it was asked in has them already, in the same step.
    for (const shape of FRAME_FORMATS.filter(({ id }) => id !== format && existsSync(faceEditPath(clip.id, id)))) {
        await inFace(clip, shape, renewWords);
    }

    return answer;
}
