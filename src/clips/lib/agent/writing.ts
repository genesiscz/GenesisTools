import { openProject } from "@app/recorder/lib/edit";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { styleNamed } from "../caption-choice";
import type { Clip } from "../clip";
import { SAFE_WRAP } from "../safe-zone";
import { type ChangeOptions, withOps } from "./change";
import { sheetOf } from "./looks";
import { freePlace } from "./place";

export interface TextOptions extends ChangeOptions {
    from?: number;
    to?: number;
    x?: number;
    y?: number;
    size?: number;
    style?: "plain" | "plate";
    /** One of the styles of the captions, by its name; it takes the place of `style`. */
    look?: string;
    width?: number;
}

/** A look of the library needs no definition, because the editor knows it by its name; one that a person made does. */
function lookOps(name: string): EditOp[] {
    const { id, own, look } = styleNamed(name);
    return own ? [{ op: "look", id, look }] : [];
}

/** The operations that write a text; its place is looked for when none is named. */
export async function textOps({ movie, durationSec }: Clip, text: string, options: TextOptions): Promise<EditOp[]> {
    const { from = 0, size = 0.065, style = "plate", look, width = SAFE_WRAP } = options;
    const to = Math.min(options.to ?? from + 2.5, durationSec);
    const made = look ? lookOps(look) : [];
    const shape = { text, size, block: { width }, ...(look ? { look } : { style }) };
    const free =
        options.y === undefined ? await freePlace(movie, shape, { fromSec: from, toSec: to }, options.x) : null;

    if (options.y === undefined && !free) {
        throw new Error(
            "No free place is large enough for this text: a face or another text stands everywhere. Write less, make it smaller (size: 0.05), or name the place yourself with y"
        );
    }

    const place = { x: options.x ?? free?.x ?? 0.5, y: options.y ?? free?.y ?? 0.22 };
    return [...made, { op: "text", from, to, ...shape, ...place }];
}

/** One text in several looks, side by side in one picture. The clip does not change. */
export async function tryTexts(clip: Clip, text: string, looks: readonly string[], options: TextOptions = {}) {
    const { project } = await openProject(clip.movie);
    const variants = [];

    for (const look of looks) {
        variants.push({ name: look, project: await withOps(await textOps(clip, text, { ...options, look }))(project) });
    }

    const from = options.from ?? 0;
    const to = Math.min(options.to ?? from + 2.5, clip.durationSec);
    // Late in its time every letter has come in.
    return { ...(await sheetOf({ clip, variants, atSec: from + (to - from) * 0.7 })), looks };
}
