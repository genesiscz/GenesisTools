import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Box } from "./facts";

/** A blur or a black box that somebody laid over this part of the source picture, so that nobody sees it then. */
export const isCovered = ({ redactions = [] }: Pick<EditProject, "redactions">, sec: number, box: Box): boolean =>
    redactions.some(
        (part) =>
            part.style !== "spotlight" &&
            part.startUs / 1e6 <= sec &&
            part.endUs / 1e6 > sec &&
            part.x <= box.x + 0.01 &&
            part.y <= box.y + 0.01 &&
            part.x + part.width >= box.x + box.width - 0.01 &&
            part.y + part.height >= box.y + box.height - 0.01
    );
