import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { cardsLeadUs } from "@genesiscz/utils/recording-editor/overlays";
import { outputDurationUs, readProject } from "@genesiscz/utils/recording-editor/project";
import type { RenderStill } from "../clip-still";
import { masterOf, settled } from "./build";
import { compilationDir } from "./store";

const USUAL_WIDTH = 640;
/** The window keeps the old picture until the new one is there, so some of them take turns. */
const TURNS = 4;
let turn = 0;

/** A picture of the finished video, from the edit over the movie that is there now. */
export async function stillOfWhole({
    id,
    atSec,
    width = USUAL_WIDTH,
    render,
    signal,
}: {
    id: string;
    /** Of the finished file. */
    atSec: number;
    width?: number;
    render: RenderStill;
    signal: AbortSignal;
}): Promise<{ path: string; atSec: number }> {
    const master = masterOf(settled(id));

    if (!master) {
        throw new Error("Nothing of this video is built yet. Build it first, then there is a picture of it.");
    }

    const edit = readProject(master.path);
    const lead = cardsLeadUs(edit) / 1e6;
    // A card that a person made in the editor is drawn by the export only, so there it shows the nearest picture.
    const at = Math.min(Math.max(0, atSec - lead), Math.max(0, outputDurationUs(edit) / 1e6 - 0.05));
    const dir = compilationDir(id, "stills");
    const path = join(dir, `still-${turn++ % TURNS}.jpg`);
    const part = path.replace(/\.jpg$/u, ".part.jpg");
    mkdirSync(dir, { recursive: true });
    await render({ edit: master.path, atSec: at, out: part, width }, signal);
    renameSync(part, path);
    return { path, atSec: Math.round((at + lead) * 1000) / 1000 };
}
