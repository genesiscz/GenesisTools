import { CLIP_FORMAT } from "../clip-format";
import { sharedArea } from "../crop";
import { type FactsFile, factsOf } from "../facts";
import { isFull, type LayoutId, layoutIn, type PartBoxes } from "./layouts";
import type { ClipScenes, KnownScene, SceneChoice, SceneSpan } from "./spans";

/**
 * What a person said about the scenes of a clip, read for another shape of the picture. Where his camera stands is true
 * in every shape. Which part of the game shows, and in which layout, was chosen for one of them.
 */

const camerasOf = (boxes: PartBoxes | undefined): PartBoxes =>
    Object.fromEntries(
        (["camera", "camera-2"] as const).flatMap((part) => (boxes?.[part] === undefined ? [] : [[part, boxes[part]]]))
    );

export interface Liked {
    fromSec: number;
    toSec: number;
    layout: LayoutId;
}

/** The scenes of a clip as another shape starts with them, and what the chosen layouts say there. */
export function scenesFor(
    format: string,
    home: ClipScenes | undefined,
    facts: FactsFile
): { scenes: ClipScenes; likes: Liked[] } {
    const choices = home?.choices ?? [];
    // Two boxes that somebody drew in a camera that fills the picture are what a half of an upright one shows, and no
    // windows of the stream.
    const isPartOfFull = ({ fromSec, toSec }: SceneChoice) =>
        factsOf(facts, "scene").some(
            (scene) =>
                isFull(scene.camera) && (fromSec + toSec) / 2 >= scene.fromSec && (fromSec + toSec) / 2 < scene.toSec
        );
    return {
        scenes: {
            choices: choices.flatMap((choice): SceneChoice[] => {
                const { fromSec, toSec, boxes } = choice;
                const own = isPartOfFull(choice) ? {} : camerasOf(boxes);
                return Object.keys(own).length > 0 ? [{ fromSec, toSec, boxes: own }] : [];
            }),
            changes: home?.changes ?? [],
        },
        likes: choices.flatMap(({ fromSec, toSec, layout }) => {
            const like = layout ? layoutIn(format, layout) : null;
            return like ? [{ fromSec, toSec, layout: like }] : [];
        }),
    };
}

/** The choices of this shape on top of the ones that it starts with. */
export function withOwn({ choices, changes }: ClipScenes, own: ClipScenes | undefined): ClipScenes {
    const mine = own?.choices ?? [];
    const isNear = (a: SceneChoice, b: SceneChoice) =>
        Math.min(a.toSec, b.toSec) - Math.max(a.fromSec, b.fromSec) >= 0.5 * (b.toSec - b.fromSec);
    return {
        choices: [
            ...mine.map((choice) => {
                const under = choices.find((other) => isNear(other, choice));
                return { ...choice, boxes: { ...under?.boxes, ...choice.boxes } };
            }),
            // An inherited choice gives way only for the time that an own one covers, and goes on around it.
            ...choices.flatMap((choice) =>
                outside(
                    choice,
                    mine.filter((other) => isNear(choice, other))
                )
            ),
        ],
        changes: [...changes, ...(own?.changes ?? [])],
    };
}

/** A rest of a choice that is shorter than this is no stretch of its own. */
const LEAST_REST_SEC = 0.4;

/** A choice in the pieces that these others leave free. */
function outside(choice: SceneChoice, taken: readonly SceneChoice[]): SceneChoice[] {
    if (taken.length === 0) {
        return [choice];
    }

    let at = choice.fromSec;
    const rest: SceneChoice[] = [];

    for (const { fromSec, toSec } of [...taken].sort((a, b) => a.fromSec - b.fromSec)) {
        rest.push({ ...choice, fromSec: at, toSec: Math.min(fromSec, choice.toSec) });
        at = Math.max(at, toSec);
    }

    rest.push({ ...choice, fromSec: at, toSec: choice.toSec });
    return rest.filter(({ fromSec, toSec }) => toSec - fromSec >= LEAST_REST_SEC);
}

/** The remembered scenes of a streamer were laid out in the clip's own shape. */
export const knownFor = (
    format: string,
    known: readonly KnownScene[] | undefined
): readonly KnownScene[] | undefined =>
    format === CLIP_FORMAT
        ? known
        : known?.map((scene) => ({ ...scene, boxes: camerasOf(scene.boxes), layout: null, values: {} }));

/** A box that somebody drew where the scan saw no window, down to the lower edge: he stands there without one. */
const FREE = { shared: 0.6, bottom: 0.985 };

/** Whether he stands in front of the game without a window around him, by the scan or by the box that was drawn. */
export function standsFree({ cutOut, byHand, boxes: { camera }, found }: SceneSpan): boolean {
    const isDrawn = byHand.includes("camera") && camera && camera.y + camera.height >= FREE.bottom;
    return cutOut || Boolean(isDrawn && (!found.camera || sharedArea(found.camera, camera) < FREE.shared));
}
