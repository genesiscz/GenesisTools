import { existsSync } from "node:fs";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { readProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { type ClipState, stateOf } from "../clip-state";
import { stepNames } from "../clip-steps";
import { faceNow } from "../compilation/face-now";
import { readFacts } from "../facts";
import { faceEditPath } from "../paths";
import type { ClipDetail } from "./protocol";

/** What a window has to know about a clip in another shape. Null when it is the clip's own one. */
export async function shapeDetail(
    clip: Clip,
    format: string
): Promise<{
    state: ClipState | null;
    steps: ReturnType<typeof stepNames>;
    shape: ClipDetail["shape"];
} | null> {
    const { edit, list, derived, directed } = await faceNow(clip, formatNamed(format));

    if (!list) {
        return null;
    }

    const path = faceEditPath(clip.id, format);
    return {
        state: readFacts(clip.movie) ? await stateOf({ movie: path, edit, file: list.file }) : null,
        steps: existsSync(path) ? stepNames(path, readProject(path)) : { undo: null, redo: null },
        shape: { format, edit: path, byHand: derived?.byHand ?? [], left: directed?.left ?? [] },
    };
}
