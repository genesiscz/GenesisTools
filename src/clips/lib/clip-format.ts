import { type FrameFormat, formatNamed, formatOfAspect } from "@genesiscz/utils/recording-editor/formats";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";

/** The shape a clip is made in until its edit says another. */
export const CLIP_FORMAT = "9x16";

/** An upright layout says so, because it draws the whole frame. */
export const UPRIGHT_ONLY = [CLIP_FORMAT] as const;

/** The format of a clip's edit, by the shape of its canvas. A shape that is no format counts as the clip's own. */
export function clipFormat(edit: Pick<EditProject, "frame">): FrameFormat {
    return formatOfAspect(edit.frame?.aspect) ?? formatNamed(CLIP_FORMAT);
}

/** Whether something that is made for some formats can stand in this one. */
export const worksIn = ({ formats }: { formats: "all" | readonly string[] }, format: string): boolean =>
    formats === "all" || formats.includes(format);
