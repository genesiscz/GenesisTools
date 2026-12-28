import { existsSync } from "node:fs";
import { openProject } from "@app/recorder/lib/edit";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { nameStep } from "../../../clip-state";
import { HAND, settleFace } from "../../../compilation/face-steps";
import { readFacts } from "../../../facts";
import { faceEditPath } from "../../../paths";
import type { DoorParts, Shape } from "../../shape-doors";
import { answered } from "../../tune-handlers";

const revisionOf = async (path: string) => (existsSync(path) ? (await openProject(path)).project.revision : null);

export function shapeHandlers({ clipOf, detail, changed }: DoorParts) {
    return {
        "clip.settle": ({ clipId, format, name = HAND }: Shape & { name?: string }) =>
            answered(async () => {
                const clip = clipOf(clipId);
                const path = format ? faceEditPath(clipId, format) : clip.movie;
                const before = await revisionOf(path);

                if (format) {
                    await settleFace(clip, formatNamed(format), name);
                } else if (readFacts(clip.movie)) {
                    await nameStep(clip.movie, name);
                }

                // Whoever hears of a change asks again, so nothing is said when there is nothing new.
                if ((await revisionOf(path)) !== before) {
                    changed({ what: "clip", id: clipId });
                }

                return { ...(await detail(clipId, format)), warnings: [] };
            }),
    };
}
