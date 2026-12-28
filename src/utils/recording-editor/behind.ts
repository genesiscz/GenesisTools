import { basename } from "node:path";
import type { EditProject } from "./project";

/**
 * Where a layer stands in the depth of the picture. "texts": under the captions and the texts, on the picture.
 * "person": there too, and the person of the movie stands in front of it (a matte cuts the person out). Absent: over
 * everything, as layers always did.
 */
export const LAYER_DEPTHS = ["texts", "person"] as const;
/** A text stands over everything (absent) or behind the person. */
export const TEXT_DEPTHS = ["person"] as const;

/** Largest text sizes, as shares of the canvas's short side. A text behind the person is a backdrop, so it may be huge. */
export const TEXT_SIZE_MAX = 0.15;
export const TEXT_SIZE_MAX_BEHIND = 0.4;

export function textSizeMax(behind: string | undefined): number {
    return behind === "person" ? TEXT_SIZE_MAX_BEHIND : TEXT_SIZE_MAX;
}

/** The matte that `tools clips scan --matte` writes beside a movie: the person as a grey movie, and where it stands. */
export function matteNameFor(video: string): string {
    return `${basename(video)}.matte.json`;
}

/** An edit in which something stands behind the person names its matte, so a copy of the edit still finds it. */
export function namingMatte(project: EditProject, behind: string | undefined): EditProject {
    return behind === "person" && !project.matte ? { ...project, matte: matteNameFor(project.source.video) } : project;
}
