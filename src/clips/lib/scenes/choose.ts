import { CLIP_FORMAT } from "../clip-format";
import type { ClipState, Plan } from "../clip-state";
import { wholePicture } from "../effects/whole-picture";
import { type Box, type FactsFile, factsOf } from "../facts";
import type { ParamValues } from "../params";
import { checkValues, mergeValues } from "../params";
import { setStage } from "../stage";
import { changeStreamerMemory } from "../streamer-memory";
import { planScenes } from "../tune";
import { isFull, type LayoutId, layoutRow, layoutsFor, PARTS, type PartBoxes } from "./layouts";
import {
    type ClipScenes,
    type KnownScene,
    knownScene,
    overlapOf,
    type SceneChange,
    type SceneChoice,
    type SceneSpan,
} from "./spans";
import { blockedHere } from "./speaker";

/** What a person says about one stretch, or about all of them. Everything that is left out stays as it is. */
export interface SceneWish {
    /** The id of a stretch, or "all". */
    span: string;
    /** null: this part is not in the picture here. */
    boxes?: PartBoxes;
    /** null: the look of the clip decides again. */
    layout?: LayoutId | null;
    /** The controls of the layout; null takes one back. */
    values?: ParamValues;
    /** Moves the border to the stretch before or after. */
    fromSec?: number;
    toSec?: number;
    /** Every clip of this streamer that shows this scene starts with the same. */
    remember?: boolean;
    /** The layout was changed in the editor, and this change may take its place. */
    replace?: boolean;
}

const NOTHING: ClipScenes = { choices: [], changes: [] };

const scenesOf = ({ file }: ClipState): ClipScenes => file.scenes ?? NOTHING;

function spansFor(state: ClipState, id: string): SceneSpan[] {
    const spans = [...setStage(state.input).scenes];
    const wanted = id === "all" ? spans : spans.filter((span) => span.id === id);

    if (wanted.length === 0) {
        throw new Error(`No stretch ${id} in this clip. It has ${spans.map((span) => span.id).join(", ")}`);
    }

    return wanted;
}

/** The whole picture stands over the whole clip as one effect, and not as a layout of its stretches. */
export const isWholePicture = ({ file }: ClipState): boolean =>
    file.proposals.some(({ effect, state }) => effect === wholePicture.id && state === "accepted");

const choiceFor = (choices: readonly SceneChoice[], span: Pick<SceneSpan, "fromSec" | "toSec">) =>
    choices.find((choice) => overlapOf(choice, span) >= 0.5);

/** The box as the picture allows it: inside, and not smaller than a hand can mean. */
function insidePicture({ x, y, width, height }: Box): Box {
    const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
    const wide = clamp(width, 0.03, 1);
    const tall = clamp(height, 0.03, 1);
    return { x: clamp(x, 0, 1 - wide), y: clamp(y, 0, 1 - tall), width: wide, height: tall };
}

const cleaned = (boxes: PartBoxes): PartBoxes =>
    Object.fromEntries(
        PARTS.flatMap((part) => {
            const box = boxes[part];
            return box === undefined ? [] : [[part, box && insidePicture(box)]];
        })
    );

/** One change of the clip. Nothing is written yet, so a still can show it first. */
export function planWish(state: ClipState, wish: SceneWish): Plan {
    const { choices, changes } = scenesOf(state);
    const { format = CLIP_FORMAT } = state.input.context;
    const spans = spansFor(state, wish.span);
    const borders: SceneChange[] = [];

    if (spans.length === 1 || wish.span !== "all") {
        const [{ fromSec, toSec }] = spans;

        if (wish.fromSec !== undefined && fromSec > 0) {
            borders.push({ kind: "move", atSec: fromSec, toSec: wish.fromSec });
        }

        if (wish.toSec !== undefined) {
            borders.push({ kind: "move", atSec: toSec, toSec: wish.toSec });
        }
    }

    const boxes = wish.boxes && cleaned(wish.boxes);
    const made = spans.map((span): SceneChoice => {
        const before = choiceFor(choices, span);
        const layout = wish.layout === undefined ? before?.layout : wish.layout;
        const id = layout ?? span.layout;
        const own = { ...span.boxes, ...boxes };
        if (wish.layout && !layoutRow(wish.layout).formats.includes(format)) {
            const own = layoutsFor(format).map(({ id }) => id);
            throw new Error(
                `"${wish.layout}" is a layout for another shape of the picture. Here it is one of ${own.join(", ")}`
            );
        }

        const blocked = wish.layout ? blockedHere(layoutRow(wish.layout), own, state.input.facts, span) : null;

        // For all stretches at once the ones that cannot have the layout keep theirs.
        if (blocked && wish.span !== "all") {
            throw new Error(`"${layoutRow(wish.layout ?? "split").title}" cannot be here. ${blocked}`);
        }

        const values =
            wish.values && !blocked
                ? mergeValues(before?.values, checkValues(layoutRow(id ?? "split").params, wish.values))
                : before?.values;
        // A stretch that cannot have the layout keeps the one that a person gave it, with its settings.
        const keeps = blocked ? before?.layout : layout;
        return {
            fromSec: wish.fromSec !== undefined && wish.span !== "all" ? wish.fromSec : span.fromSec,
            toSec: wish.toSec !== undefined && wish.span !== "all" ? wish.toSec : span.toSec,
            ...(before?.boxes || boxes ? { boxes: { ...before?.boxes, ...boxes } } : {}),
            ...(keeps === undefined ? {} : { layout: keeps }),
            ...(values && Object.keys(values).length > 0 ? { values } : {}),
        };
    });
    const isChosen = wish.layout !== undefined;
    // One effect cannot show the whole picture in some stretches only, so there it becomes their layout.
    const others: SceneChoice[] =
        isChosen && isWholePicture(state)
            ? setStage(state.input)
                  .scenes.filter((span) => !spans.some(({ id }) => id === span.id))
                  .map(({ fromSec, toSec, ...span }) => {
                      const before = choiceFor(choices, { fromSec, toSec });
                      return { ...before, fromSec, toSec, layout: before?.layout ?? span.layout ?? "whole" };
                  })
            : [];
    const moved = [...spans, ...others];
    const kept = choices.filter((choice) => !moved.some((span) => choiceFor([choice], span)));
    const title = wish.layout ? `Layout "${layoutRow(wish.layout).title}"` : borders.length > 0 ? "Border" : "Boxes";
    return planScenes(
        state,
        {
            choices: [...kept, ...others, ...made].sort((a, b) => a.fromSec - b.fromSec),
            changes: [...changes, ...borders],
        },
        { say: title, replace: wish.replace, isChosen }
    );
}

/** A change that was missed, or one that is none. */
export function planBorder(
    state: ClipState,
    change: Extract<SceneChange, { kind: "add" | "remove" }>,
    { replace }: { replace?: boolean } = {}
): Plan {
    const { choices, changes } = scenesOf(state);
    const at = change.atSec;
    // Both halves of a stretch start as the whole one was; a joined one follows its longer half.
    const next =
        change.kind === "add"
            ? choices.flatMap((choice) =>
                  at > choice.fromSec && at < choice.toSec
                      ? [
                            { ...choice, toSec: at },
                            { ...choice, fromSec: at },
                        ]
                      : [choice]
              )
            : choices;
    return planScenes(
        state,
        { choices: next, changes: [...changes, change] },
        { say: change.kind === "add" ? "New stretch" : "Joined stretches", replace }
    );
}

/** Everything that a person chose about one stretch, or about all, is forgotten. */
export function planForget(state: ClipState, id: string): Plan {
    const { choices, changes } = scenesOf(state);

    if (id === "all") {
        return planScenes(state, NOTHING, { say: "Scenes, as they were found", replace: true });
    }

    const spans = spansFor(state, id);
    return planScenes(
        state,
        { choices: choices.filter((choice) => !spans.some((span) => choiceFor([choice], span))), changes },
        { say: "Scene, as it was found", replace: true }
    );
}

const PLACES = ["left", "middle", "right"] as const;
const HEIGHTS = ["top", "middle", "bottom"] as const;

/** "top right", "bottom left", "middle": where a box stands in the picture, as a person says it. */
export function placeName(box: Box): string {
    const third = (value: number) => Math.min(2, Math.floor(value * 3));
    const across = PLACES[third(box.x + box.width / 2)];
    const down = HEIGHTS[third(box.y + box.height / 2)];
    return across === "middle" && down === "middle" ? "middle" : `${down} ${across}`;
}

export const sceneTitle = (camera: Box | null): string =>
    camera === null ? "No camera" : isFull(camera) ? "Camera fills the picture" : `Camera ${placeName(camera)}`;

const MOST_SCENES = 24;

/** The ones that a person never touched go first when there are too many. */
const mostUseful = (scenes: readonly KnownScene[]) =>
    [...scenes]
        .sort((a, b) => Number(isOwn(b)) - Number(isOwn(a)) || b.seenAt.localeCompare(a.seenAt))
        .slice(0, MOST_SCENES);

function freeId(scenes: readonly KnownScene[]): string {
    const ids = new Set(scenes.map((scene) => scene.id));
    const numbers = Array.from({ length: scenes.length + 1 }, (_, index) => `scene-${index + 1}`);
    return numbers.find((id) => !ids.has(id)) ?? `scene-${scenes.length + 1}`;
}

/** Saves a stretch as a scene of its streamer, with the boxes and the layout that a person gave it. */
export function rememberScene(slug: string, span: SceneSpan, now = new Date()): KnownScene {
    const camera = span.found.camera ?? span.boxes.camera ?? null;
    const byHand = Object.fromEntries(span.byHand.map((part) => [part, span.boxes[part] ?? null]));
    const sceneIn = (scenes: readonly KnownScene[]): KnownScene => {
        const known = span.known ? scenes.find((scene) => scene.id === span.known?.id) : undefined;
        return {
            id: known?.id ?? freeId(scenes),
            title: known?.title ?? sceneTitle(camera),
            camera,
            still: span.overlays.length > 0 ? span.overlays : (known?.still ?? []),
            boxes: { ...known?.boxes, ...byHand },
            layout: span.layout,
            values: span.values,
            clips: (known?.clips ?? 0) + 1,
            seenAt: now.toISOString(),
        };
    };
    let scene = sceneIn([]);
    changeStreamerMemory(slug, ({ scenes }) => {
        scene = sceneIn(scenes);
        return { scenes: mostUseful([scene, ...scenes.filter((other) => other.id !== scene.id)]) };
    });
    return scene;
}

/** A camera that is less sure or shorter than this is no scene to know him by. */
const WORTH = { sure: 0.7, seconds: 4 };

/** Writes down which scenes a new clip shows. They only help to find the camera; nothing is laid out by them. */
export function noteScenes(slug: string, facts: FactsFile, now = new Date()): void {
    changeStreamerMemory(slug, (memory) => ({ scenes: mostUseful(withScenesOf(memory.scenes, facts, now)) }));
}

function withScenesOf(before: readonly KnownScene[], facts: FactsFile, now: Date): KnownScene[] {
    const scenes = [...before];

    for (const { camera, overlays, sure, fromSec, toSec } of factsOf(facts, "scene")) {
        if (!camera || sure < WORTH.sure || toSec - fromSec < WORTH.seconds) {
            continue;
        }

        const known = knownScene(scenes, { camera, still: overlays });
        const seenAt = now.toISOString();

        if (known) {
            // Twice in one clip is one clip.
            const clips = known.seenAt === seenAt ? known.clips : known.clips + 1;
            scenes[scenes.indexOf(known)] = { ...known, clips, seenAt };
        } else {
            const title = sceneTitle(camera);
            const still = overlays;
            scenes.push({
                id: freeId(scenes),
                title,
                camera,
                still,
                boxes: {},
                layout: null,
                values: {},
                clips: 1,
                seenAt,
            });
        }
    }

    return scenes;
}

const isOwn = (scene: KnownScene) => scene.layout !== null || Object.keys(scene.boxes).length > 0;

export function forgetScene(slug: string, id: string): KnownScene[] {
    return changeStreamerMemory(slug, ({ scenes }) => ({ scenes: scenes.filter((scene) => scene.id !== id) })).scenes;
}
