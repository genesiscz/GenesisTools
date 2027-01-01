import { openProject } from "@app/recorder/lib/edit";
import { logger } from "@genesiscz/utils/logger";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Clip } from "../clip";
import { type ClipState, openClip } from "../clip-state";
import type { Box } from "../facts";
import type { ParamValues } from "../params";
import { planBorder, planForget, planWish } from "../scenes/choose";
import type { LayoutId, PartBoxes } from "../scenes/layouts";
import { readPictures } from "../scenes/pictures";
import { type ShownLayout, type ShownScene, shownLayouts, shownScenes } from "../scenes/shown";
import { snapped } from "../scenes/window-finder";
import { setStage } from "../stage";
import { planScenes } from "../tune";
import { playsAt } from "./clock";
import { sheetOf } from "./looks";
import { previewOf, type TuningChange } from "./tuning";

const round = (value: number) => Math.round(value * 100) / 100;
const exact = (value: number) => Math.round(value * 1000) / 1000;
const boxOf = ({ x, y, width, height }: Box): Box => ({
    x: exact(x),
    y: exact(y),
    width: exact(width),
    height: exact(height),
});
/** The edges of a window are looked for in this many seconds. */
const LOOK_SEC = 8;

const at = ({ fromSec, toSec }: Pick<ShownScene, "fromSec" | "toSec">, sec: number) => sec >= fromSec && sec < toSec;

/** The stretch at a second. The very end of the clip belongs to the last one. */
export function stretchFor<S extends Pick<ShownScene, "fromSec" | "toSec">>(
    stretches: readonly S[],
    sec: number
): S | undefined {
    const last = stretches.at(-1);
    return (
        stretches.find((stretch) => at(stretch, sec)) ?? (last && Math.abs(sec - last.toSec) < 0.01 ? last : undefined)
    );
}

/** The stretch at a second. */
async function stretchAt(movie: string, sec: number | undefined): Promise<ShownScene> {
    const stretches = shownScenes(await openClip(movie));
    const found = sec === undefined ? stretches[0] : stretchFor(stretches, sec);

    if (!found) {
        throw new Error(
            stretches.length === 0
                ? "The clip was not scanned yet, so nobody knows how its picture is arranged. Run scan() first"
                : `No stretch at ${sec} s. The clip runs from ${stretches[0].fromSec} to ${stretches.at(-1)?.toSec} s`
        );
    }

    return found;
}

const spanFor = async (movie: string, sec: number | undefined) =>
    sec === undefined ? "all" : (await stretchAt(movie, sec)).id;

/** The stretches in which the game is on pause, as the scan found them. */
export const pausesOf = (state: ClipState) => setStage(state.input).scenes.filter((scene) => scene.paused);

const layoutLine = ({ id, about, warnings }: ShownLayout) =>
    `${id}: ${about}${warnings.length > 0 ? ` But: ${warnings.join(" ")}` : ""}`;

/** How the stream's picture is arranged over the clip, the layout of each stretch, and the ones that it can have. */
export async function layoutsOf(movie: string, sec?: number) {
    const state = await openClip(movie);
    const stretches = shownScenes(state);
    const longest = [...stretches].sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec))[0];
    const wanted = sec === undefined ? longest : stretches.find((stretch) => at(stretch, sec));

    if (!wanted) {
        throw new Error("No stretch there. Run scan() first when the clip is new");
    }

    const pauses = pausesOf(state);
    const { layouts } = shownLayouts(state, wanted.id);
    const now = layouts.find((layout) => layout.id === wanted.layout);
    return {
        stretches: stretches.map(({ fromSec, toSec, layout, chosen, say, sure, boxes }) => ({
            from: round(fromSec),
            to: round(toSec),
            layout,
            ...(chosen ? { chosen } : {}),
            picture: say,
            ...(pauses.some((pause) => pause.fromSec === fromSec) ? { paused: true } : {}),
            webcam: boxes.camera ? boxOf(boxes.camera) : null,
            sure: round(sure),
        })),
        /** What the stretch at the second, or else the longest one, can have. */
        for: { from: round(wanted.fromSec), to: round(wanted.toSec) },
        can: layouts.filter((layout) => !layout.blocked).map(layoutLine),
        cannot: layouts.flatMap(({ id, blocked }) => (blocked ? [`${id}: ${blocked}`] : [])),
        ...(now && now.params.length > 0
            ? { set: Object.fromEntries(now.params.map(({ id, label }) => [id, { is: now.values[id], label }])) }
            : {}),
    };
}

/** A box that somebody read off a picture, with its sides on the edges of the window that stands there. */
export async function snapTo(movie: string, box: Box, sec?: number, signal?: AbortSignal): Promise<Box> {
    const { fromSec, toSec } = await stretchAt(movie, sec);
    const middle = sec ?? (fromSec + toSec) / 2;
    const range = {
        fromSec: Math.max(fromSec, middle - LOOK_SEC / 2),
        toSec: Math.min(toSec, middle + LOOK_SEC / 2),
    };

    try {
        const { list } = await readPictures({ movie, fps: 4, range, signal });
        return snapped(box, list) ?? box;
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn(
            { error, movie },
            "[clips] the edges of the window were not looked for; the box stays as it was given"
        );
        return box;
    }
}

export interface LayoutWish {
    /** A second of the stretch that is meant; absent: all of them. */
    at?: number;
    boxes?: PartBoxes;
    /** The controls of the layout. */
    values?: ParamValues;
    /** Also when somebody changed the layout by hand in the editor. */
    replace?: boolean;
}

/** One layout for a stretch or for all; "auto" gives the choice back to the look of the clip. */
export async function layoutChange(
    movie: string,
    layout: LayoutId | "auto" | undefined,
    { at: sec, boxes, values, replace }: LayoutWish
): Promise<TuningChange> {
    const span = await spanFor(movie, sec);
    const wish = {
        span,
        ...(layout ? { layout: layout === "auto" ? null : layout } : {}),
        boxes,
        values,
        replace,
    };
    const where = sec === undefined ? "the whole clip" : `the stretch at ${sec} s`;
    return {
        did: layout ? `layout ${layout} for ${where}` : `the parts of the picture for ${where}`,
        plan: (state) => planWish(state, wish),
    };
}

/** A border of the stretch as near as this is the border of the fault. */
const NEAR_SEC = 1.5;
const STEP_SEC = 0.1;

/** How much of a range is in the result. Nobody has seen the fault in seconds that are cut out, and nobody saw them good. */
const playedSec = (edit: EditProject, fromSec: number, toSec: number) =>
    Array.from(
        { length: Math.max(0, Math.round((toSec - fromSec) / STEP_SEC)) },
        (_, n) => fromSec + n * STEP_SEC
    ).filter((sec) => playsAt(edit, sec) !== null).length * STEP_SEC;

/** Other boxes for the parts of the picture between two seconds. The clip gets borders there when it has none. */
export function partsChange({ from, to, boxes }: { from: number; to: number; boxes: PartBoxes }): TuningChange {
    return {
        did: `the parts of the picture from ${round(from)} to ${round(to)} s`,
        plan: (state) => {
            const middle = (from + to) / 2;
            const stretches = shownScenes(state);
            const stretch = stretches.find((item) => at(item, middle)) ?? stretches.at(-1);
            const { choices, changes } = state.file.scenes ?? { choices: [], changes: [] };

            if (!stretch) {
                throw new Error("The clip was not scanned yet. Run scan() first");
            }

            const fromSec = playedSec(state.edit, stretch.fromSec, from) > NEAR_SEC ? from : stretch.fromSec;
            const toSec = playedSec(state.edit, to, stretch.toSec) > NEAR_SEC ? to : stretch.toSec;
            const borders = [fromSec, toSec].filter((sec) => sec > stretch.fromSec && sec < stretch.toSec);
            // Both halves of a chosen stretch keep what was chosen, and only the middle one gets the other boxes.
            const parted = borders.reduce(
                (list, sec) =>
                    list.flatMap((choice) =>
                        sec > choice.fromSec && sec < choice.toSec
                            ? [
                                  { ...choice, toSec: sec },
                                  { ...choice, fromSec: sec },
                              ]
                            : [choice]
                    ),
                choices
            );
            const before = parted.find((choice) => at(choice, middle));
            const own = { ...before, fromSec, toSec, boxes: { ...before?.boxes, ...boxes } };
            return planScenes(
                state,
                {
                    choices: [...parted.filter((choice) => choice !== before), own].sort(
                        (a, b) => a.fromSec - b.fromSec
                    ),
                    changes: [...changes, ...borders.map((atSec) => ({ kind: "add" as const, atSec }))],
                },
                { say: "Boxes" }
            );
        },
    };
}

/** One second of the clip in several layouts, side by side in one picture. The clip does not change. */
export async function tryLayouts(clip: Clip, layouts: readonly LayoutId[], at?: number) {
    const stretches = shownScenes(await openClip(clip.movie));
    const { project } = await openProject(clip.movie);
    const sec =
        at ?? stretches.map((stretch) => stretch.atSec).find((middle) => playsAt(project, middle) !== null) ?? 0;
    const variants = [];

    for (const layout of layouts) {
        const change = await layoutChange(clip.movie, layout, { at: sec });
        variants.push({ name: layout, project: await previewOf(clip.movie, change)() });
    }

    return { ...(await sheetOf({ clip, variants, atSec: sec })), layouts };
}

/** The picture of the stream changes at a second, or it does not, although the scan thought so. */
export const sceneChange = (atSec: number, there: boolean): TuningChange => ({
    did: there ? `the picture changes at ${atSec} s` : `no change of the picture at ${atSec} s`,
    plan: (state) => planBorder(state, { kind: there ? "add" : "remove", atSec }),
});

/** Forgets every layout and box that somebody chose. */
export const layoutReset: TuningChange = {
    did: "every layout as the scan found it",
    plan: (state) => planForget(state, "all"),
};
