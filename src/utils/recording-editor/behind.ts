import { win32 } from "node:path";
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

const ONLY_EMOJI =
    /^(?:\s|\p{Regional_Indicator}|(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F\u20E3?)(?:\p{Emoji_Modifier}|[\u{E0020}-\u{E007E}]+\u{E007F}|\u200D(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F?))*)+$/u;

/** A text of nothing but emoji is a sticker and no line to read, so it may be as large as a backdrop. */
export function textSizeMax({ text, behind }: { text: string; behind?: string }): number {
    const isSticker = text.trim() !== "" && ONLY_EMOJI.test(text);
    return behind === "person" || isSticker ? TEXT_SIZE_MAX_BEHIND : TEXT_SIZE_MAX;
}

/** The matte that `tools clips scan --matte` writes beside a movie: the person as a grey movie, and where it stands. */
export function matteNameFor(video: string): string {
    // win32 takes both separators, so an edit that was made on Windows names the same file.
    return `${win32.basename(video)}.matte.json`;
}

/** An edit in which something stands behind the person names its matte, so a copy of the edit still finds it. */
export function namingMatte(project: EditProject, behind: string | undefined): EditProject {
    return behind === "person" && !project.matte ? { ...project, matte: matteNameFor(project.source.video) } : project;
}
