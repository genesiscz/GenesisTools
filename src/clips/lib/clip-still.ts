import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { computeEdit } from "@app/recorder/lib/edit";
import { type PictureSize, StillServer } from "@app/recorder/lib/still-server";
import { type EditProject, outputTimeOf, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { ensureTakes } from "./audience/voice-takes";
import type { Clip } from "./clip";
import { CLIP_FORMAT } from "./clip-format";
import { type ClipState, type Plan, planOps } from "./clip-state";
import { isLayout } from "./director-rules";
import { portraitFrame } from "./effects/portrait";
import { readJsonFile, writeJsonFile } from "./json-file";
import { clipDir } from "./paths";
import { editKey, hasShape, joinedMark } from "./preview";
import { ensureSounds } from "./sounds";
import { StillLine } from "./still-line";

export interface StillRequest {
    edit: string;
    /** In the finished clip. */
    atSec: number;
    out: string;
    /** The width of the picture in pixels. */
    width: number;
    /** One of a list. The picture that a person judges goes before it. */
    isSmall?: boolean;
    /** Whether a newer one was asked for in its place. */
    isOld?: () => boolean;
}
export type RenderStill = (request: StillRequest, signal: AbortSignal) => Promise<PictureSize>;

let stills: StillServer | undefined;
const line = new StillLine(({ edit, atSec, out, width }, signal) => {
    stills ??= new StillServer();
    return stills.draw({ path: edit, atSeconds: atSec, out, width }, signal);
});

/** From the app, whose process stays open between two pictures. */
export const renderStill: RenderStill = (request, signal) => line.draw(request, signal);

/** The edit as it would be after a plan. Nothing is saved. */
export async function editWith(state: ClipState, plan: Plan | null): Promise<EditProject> {
    const ops = plan ? planOps(state, plan) : [];
    // The editor refuses an operation whose sound is not there yet, also when nobody will hear it.
    ensureSounds(ops);
    await ensureTakes(ops, state.movie);
    const edit = ops.length > 0 ? (await computeEdit({ project: state.edit, ops, fresh: true })).project : state.edit;
    // The clip in another shape has a frame of its own. One that nobody edited yet is upright, as every place shows it.
    return hasShape(edit) || isOtherShape(state)
        ? edit
        : (await computeEdit({ project: edit, ops: [portraitFrame()], fresh: true })).project;
}

const isOtherShape = ({ input }: ClipState): boolean => (input.context.format ?? CLIP_FORMAT) !== CLIP_FORMAT;

/** The clip in its layout and nothing on it: no caption, no hook, no effect. An example of one is drawn on this. */
export async function bareEdit(state: ClipState): Promise<EditProject> {
    const { edit, file } = state;

    if (isOtherShape(state)) {
        // What the director laid out for this shape, without everything that somebody could read or look at on it.
        return { ...edit, texts: [] };
    }

    const ops = file.proposals
        .filter(({ effect, state }) => state === "accepted" && isLayout(effect))
        .flatMap((proposal) => proposal.ops);
    const { project } = await computeEdit({
        project: wholeProject(edit.source),
        ops: ops.some(({ op }) => op === "frame") ? ops : [portraitFrame(), ...ops],
        fresh: true,
    });
    return project;
}

/** Two pictures take turns, so that the window keeps the old one until the new one is there. */
const turns = new Map<string, number>();

function nextTurn(key: string): number {
    const turn = ((turns.get(key) ?? -1) + 1) % 4;
    turns.set(key, turn);
    return turn;
}

const sizeSchema = z.object({ width: z.number(), height: z.number() });

/** One picture of the finished clip at a second of its movie. A second that is cut away shows the next one that plays. */
export async function renderStillOf({
    clip,
    project,
    atSec,
    width,
    slot,
    keep = false,
    render,
    signal,
    ...how
}: {
    clip: Clip;
    project: EditProject;
    atSec: number;
    width: number;
    slot: string;
    /** The picture stays until the clip changes: a list asks for it each time that it opens. */
    keep?: boolean;
    render: RenderStill;
    signal: AbortSignal;
} & Pick<StillRequest, "isSmall" | "isOld">): Promise<{ path: string; width: number; height: number; atSec: number }> {
    const dir = join(clipDir(clip.id), "stills");
    mkdirSync(dir, { recursive: true });
    const turn = keep
        ? [editKey(project), joinedMark(clip), Math.round(atSec * 100), width]
              .filter((part) => part !== undefined)
              .join("-")
        : nextTurn(`${clip.id}/${slot}`);
    const edit = join(dir, `${slot}-${turn}.edit.json`);
    const path = join(dir, `${slot}-${turn}.jpg`);
    const part = join(dir, `.${slot}-${turn}.part.jpg`);

    if (keep) {
        const saved = readJsonFile(`${path}.json`, sizeSchema);

        if (saved && existsSync(path)) {
            return { path, ...saved, atSec };
        }

        for (const name of readdirSync(dir).filter((item) => item.startsWith(`${slot}-`))) {
            unlinkSync(join(dir, name));
        }
    }

    writeProject(edit, project);
    const size = await render(
        { edit, atSec: (outputTimeOf(project, atSec * 1e6) ?? 0) / 1e6, out: part, width, ...how },
        signal
    );
    renameSync(part, path);

    if (keep) {
        writeJsonFile(`${path}.json`, sizeSchema, size);
    }

    return { path, ...size, atSec };
}
