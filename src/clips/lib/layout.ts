import { SafeJSON } from "@genesiscz/utils/json";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { BreathingValues } from "./breathing";
import { clamp, middleOf, type Size, sharedArea, showsAll, WHOLE } from "./crop";
import type { Box, FactOf, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { gameIn, isPage } from "./game-view";
import { headsIn } from "./heads";
import { median } from "./motion";
import { type ArrangeInput, arrange, layOut, type PlacedPart, partsOf, placedOn } from "./scenes/arrange";
import { faceAlone } from "./scenes/face-alone";
import { isTooWide } from "./scenes/head-room";
import { blockedBy, isFull, isOfTwo, isPerson, type LayoutId, layoutRow } from "./scenes/layouts";
import { cutBy, personsIn } from "./scenes/persons";
import { areWorthHalves } from "./scenes/side-by-side";
import { type SceneSpan, sceneSpans } from "./scenes/spans";
import { breathingStacks, type StackWishes } from "./stack";

export { clamp, cropOf, middleOf, nearer } from "./crop";
export { type HeadFact, headNear, headsIn, meantAt } from "./heads";
export { type PlacedPart, partsOf } from "./scenes/arrange";
export { bandsOf, type StackWishes } from "./stack";

/**
 * How a stretch of the clip fills the 9:16 picture. "stack": the webcam above, the game below. "head": the movie fills
 * the height and the camera follows the head. "parts": any other layout of the list, as parts at their places. "source":
 * nobody laid it out, so the movie is seen as it is.
 */
export type LayoutSpan =
    | {
          kind: "stack";
          fromSec: number;
          toSec: number;
          webcam: Box;
          game: Box;
          seam: number;
          /** Set where the layout breathes: which of the two is the large one now. */
          large?: "face" | "game";
          /** The game stands above and the face below. */
          swapped?: true;
          layout?: LayoutId;
      }
    /** `paused`: only for the time in which the game is on pause. */
    | { kind: "parts"; fromSec: number; toSec: number; layout: LayoutId; parts: PlacedPart[]; paused?: true }
    /** `path`: the way of the camera that stands in the edit. Absent: it is planned (camera-path.ts). */
    | { kind: "head"; fromSec: number; toSec: number; view?: HeadView; layout?: LayoutId; path?: CameraKeys }
    /** `why`: what the director would have left out and could not. */
    | { kind: "source"; fromSec: number; toSec: number; layout?: LayoutId; why?: string };

/** Where the camera stands over time, in the words of the editor. */
export type CameraKeys = NonNullable<NonNullable<Extract<EditOp, { op: "frame" }>["layout"]>["focusTrack"]>;

/** "always": the face stays in the middle. "calm": the camera moves only when the head leaves it. */
export const FOLLOWS = ["always", "calm", "still"] as const;
export type Follow = (typeof FOLLOWS)[number];

/** What a person wants of the camera on the head. Absent: the picture fills the height with the face in the middle. */
export interface HeadView {
    /** 1.5 shows two thirds of the height. */
    closer: number;
    /** The head stands this share of the picture to the right of its middle. */
    aside: number;
    /** How the camera goes with the head. */
    follow: Follow;
    /** The height of the heads in the source, 0..1 from its top. A closer view stands around it. */
    y: number;
}

/** What a person wants of the picture of a head: the view of the camera, or room beside the head and no camera. */
export interface HeadWishes extends Omit<HeadView, "y"> {
    /** The share of the width of the camera that shows. Null: as much as the head needs. */
    room: number | null;
    /** Everybody in the camera stays in the picture. Else it goes to the one who speaks. */
    everybody?: boolean;
}

/** What the 9:16 picture shows of the source while the camera is on the head, in shares of the source. */
export function headWindow({ source, canvas, view }: { source: Size; canvas: Size; view?: HeadView }) {
    const closer = view?.closer ?? 1;
    const shown = (canvas.width / canvas.height) * (source.height / source.width);
    const height = Math.min(1, 1 / closer);
    return {
        width: Math.min(1, shown / closer),
        height,
        top: clamp((view?.y ?? 0.5) - height / 2, 0, 1 - height),
    };
}

/** The camera has one view for all scenes with a head. */
export const headViewOf = (layout: readonly LayoutSpan[]): HeadView | undefined =>
    layout.flatMap((span) => (span.kind === "head" && span.view ? [span.view] : []))[0];

export type Stack = Extract<LayoutSpan, { kind: "stack" }>;

interface Times {
    fromSec: number;
    toSec: number;
}

const TWO_PEOPLE = layoutRow("two-people");
/** A webcam box that shows for less than this is a wrong hit and no scene. */
const MIN_STACK_SEC = 1.2;
/** Right windows go down to 0.37 where a dark room stands on a dark game. The wrong ones of 50 clips had 0.52 and more. */
const MIN_WEBCAM_SCORE = 0.3;
/**
 * A head lower than this share of the picture is a face in a picture (a news photo, a sub alert), or a person too far
 * away to follow. Real scans: a photo in an article 0.05, a person in front of the camera 0.14 to 0.7.
 */
export const MIN_PERSON_HEAD = 0.09;
/**
 * A stretch this short must have clear edges. A sub alert is a small window with a face that the finder takes for a
 * webcam, and it shows for a few seconds with weaker edges (0.78 in a real scan, real windows 0.99 to 1).
 */
const SHORT_STACK_SEC = 5;
const SURE_WEBCAM_SCORE = 0.9;

/** Whether a found window is the webcam and no wrong hit. */
export function isWebcam({ score, fromSec, toSec }: FactOf<"webcam-box">): boolean {
    const seconds = toSec - fromSec;
    return seconds >= MIN_STACK_SEC && score >= (seconds < SHORT_STACK_SEC ? SURE_WEBCAM_SCORE : MIN_WEBCAM_SCORE);
}

/** The small window of the camera in a scene, or null: it fills the picture, or it is only a guess. */
export function windowIn(scenes: readonly SceneSpan[], scene: SceneSpan): Box | null {
    const { camera } = scene.boxes;
    const { layout } = scene;
    // A pause of the game cuts a scene in parts, and the window stands there through all of them.
    const standing = scenes.filter(
        ({ boxes, toSec }) => boxes.camera && sharedArea(boxes.camera, camera ?? WHOLE) > 0.95 && toSec > 0
    );
    const seconds = standing.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
    const score = Math.max(scene.sure, ...standing.map(({ sure }) => sure));
    const isClear = isWebcam({ kind: "webcam-box", box: camera ?? WHOLE, score, fromSec: 0, toSec: seconds });
    return camera && !isFull(camera) && camera.width * camera.height < 0.45 && (isClear || layout) ? camera : null;
}
/** The layouts of the whole clip in time order, without a hole. A webcam box wins over the head camera. */
export function planLayout({
    facts,
    source,
    canvas,
    wishes,
    head,
    breathing,
    scenes: given = sceneSpans({ facts, frame: { source, canvas, best: null } }),
    may,
}: {
    facts: FactsFile;
    source: Size;
    canvas: Size;
    /** What a person wants of the steady layout. */
    wishes?: StackWishes;
    head?: HeadWishes;
    breathing?: BreathingValues;
    /** Where the camera stands over the clip, with what a person chose for each stretch. */
    scenes?: readonly SceneSpan[];
    /** Which layouts are possible: an effect that is off or was dropped lays out nothing. */
    may: {
        stack: (fromSec: number) => boolean;
        head: (fromSec: number) => boolean;
        breathe?: (fromSec: number) => boolean;
    };
}): LayoutSpan[] {
    // A later look at the clip can lose one of two people. The look of the clip decides again then.
    const scenes = given.map((scene) => {
        const row = scene.layout && layoutRow(scene.layout);
        return row && isOfTwo(row) && blockedBy(row, scene.boxes) ? { ...scene, layout: null } : scene;
    });
    const windowOf = (scene: SceneSpan) => windowIn(scenes, scene);
    // What is chosen for one stretch wins over the switches of the clip.
    const general = (scene: SceneSpan) => (scene.layout && wishes ? { ...wishes, alone: false, swap: false } : wishes);
    const inputFor = (scene: SceneSpan, id: LayoutId, { fromSec, toSec }: Times): ArrangeInput => ({
        row: layoutRow(id),
        boxes: scene.boxes,
        byHand: new Set(scene.byHand),
        values: scene.values,
        facts,
        span: { fromSec, toSec },
        source,
        canvas,
        wishes: general(scene),
        cutOut: scene.cutOut,
        people: scene.people,
    });
    const as = (scene: SceneSpan, id: LayoutId, span: Times = scene): LayoutSpan => arrange(inputFor(scene, id, span));
    // One window is laid out once for the whole clip: a scene in between must not bring it back in another place.
    // Where each of two people sits in it is another thing: they move, and the window does not.
    const windowKey = ({ boxes, values, byHand }: SceneSpan) =>
        SafeJSON.stringify([{ ...boxes, "camera-person": null, "camera-person-2": null }, values, byHand]);
    const plans = new Map<string, LayoutSpan>();
    const steady = (scene: SceneSpan): LayoutSpan => {
        const key = windowKey(scene);
        const playing = scenes.filter((other) => windowKey(other) === key && windowOf(other) && !other.paused);
        // Every stretch with this window can be a pause of the game.
        const own = playing.length > 0 ? playing : [scene];
        const whole = { fromSec: own[0].fromSec, toSec: Math.max(...own.map((other) => other.toSec)) };
        const known = plans.get(key);
        const split = known ?? as(scene, "split", whole);
        const { panels } =
            known || split.kind !== "stack" ? { panels: [] } : gameIn(facts, whole, [split.webcam], true);
        // A board that no crop shows whole is better small and whole, with the camera large below it.
        const isCut = split.kind === "stack" && panels.some((panel) => !showsAll(split.game, panel));
        const plan =
            isCut && !wishes?.gamePart && !wishes?.alone && !wishes?.asked ? as(scene, "watching", whole) : split;
        plans.set(key, plan);
        return { ...plan, fromSec: scene.fromSec, toSec: scene.toSec };
    };
    const camerasOf = ({ boxes }: SceneSpan) => SafeJSON.stringify([boxes.camera, boxes["camera-2"]]);
    /** The face alone. It goes on over a change of the game for as long as the cameras stand where they are. */
    const faces = (scene: SceneSpan): LayoutSpan[] | null => {
        const isOther = (other: SceneSpan) => Boolean(other.layout) || camerasOf(other) !== camerasOf(scene);
        const at = scenes.indexOf(scene);
        const from = scenes[scenes.findLastIndex((other, index) => index < at && isOther(other)) + 1];
        const next = scenes.findIndex((other, index) => index > at && isOther(other));
        const span = { fromSec: from.fromSec, toSec: scenes[next < 0 ? scenes.length - 1 : next - 1].toSec };
        const shots = faceAlone({ facts, span, boxes: scene.boxes, source, canvas });
        const own = shots?.filter(({ fromSec, toSec }) => fromSec < scene.toSec && toSec > scene.fromSec) ?? [];
        return own.length === 0
            ? null
            : own.map((shot) => ({
                  ...shot,
                  fromSec: Math.max(shot.fromSec, scene.fromSec),
                  toSec: Math.min(shot.toSec, scene.toSec),
              }));
    };
    const shown = (canvas.width / canvas.height) * (source.height / source.width);
    const hasStack = scenes.some((scene) => scene.layout || (windowOf(scene) && may.stack(scene.fromSec)));
    const isUsual = !head || (head.closer === 1 && head.aside === 0 && head.follow === "always");
    const persons = factsOf(facts, "head").filter(({ box }) => box.height >= MIN_PERSON_HEAD);
    const view = isUsual
        ? undefined
        : {
              closer: head.closer,
              aside: head.aside,
              follow: head.follow,
              y: persons.length > 0 ? median(persons.map(({ box }) => middleOf(box).y)) : 0.5,
          };
    const viewed = (span: LayoutSpan): LayoutSpan => (span.kind === "head" && view ? { ...span, view } : span);

    // Whatever chose a layout: nobody who is in the camera for most of the stretch may be cut away by it. Only what a
    // person chose stays as he chose it.
    const isChosen = Boolean(wishes && (wishes.alone || wishes.facePart || wishes.faceHeight !== null));
    const keepingAll = (span: LayoutSpan): LayoutSpan => {
        const scene = scenes.find(({ fromSec, toSec }) => span.fromSec >= fromSec && span.fromSec < toSec);
        const camera = scene?.boxes.camera;

        // Two halves show the two who do something. A third one who only sits there is left out on purpose.
        const isPair = span.layout === "two-people";

        if (!scene || !camera || scene.layout || isChosen || isPair || personsCutBy(facts, span, camera) === 0) {
            return span;
        }

        // Whoever is alone and drops out of his camera for a moment is no guest who is lost. Without the game nobody
        // sees why he did it.
        const isAlone = personsIn(facts, span, camera).length === 1;
        const ids: readonly LayoutId[] = isFull(camera)
            ? ["camera-wide"]
            : isAlone
              ? ["split"]
              : ["split", "camera-wide", "whole"];
        const others = ids.map((id) => as(scene, id, span));
        return others.find((other) => personsCutBy(facts, other, camera) === 0) ?? span;
    };
    const laid = scenes.flatMap((scene): LayoutSpan[] => {
        const { fromSec, toSec } = scene;
        const window = windowOf(scene);

        if (scene.layout) {
            const spans = layOut(inputFor(scene, scene.layout, scene));
            return spans.map((span) =>
                scene.paused && span.kind === "parts" && !isOfTwo(layoutRow(span.layout))
                    ? { ...span, paused: true as const }
                    : span
            );
        }

        // Two boxes that somebody drew in a camera that fills the picture are two people, and no camera over a game.
        const areDrawn = isFull(scene.found.camera) && scene.boxes["camera-2"] && !blockedBy(TWO_PEOPLE, scene.boxes);

        if (areDrawn && !wishes?.alone && may.head(fromSec)) {
            return [as(scene, TWO_PEOPLE.id)];
        }

        // Behind the menu of a paused game nothing is worth half of the picture, so he gets all of it until it goes on.
        if (window && scene.paused && may.stack(fromSec) && !wishes?.alone) {
            const wide = as(scene, "camera-wide");
            return [wide.kind === "parts" ? { ...wide, paused: true as const } : wide];
        }

        const isAlone = window && may.stack(fromSec) && wishes?.alone && !wishes.facePart;
        const alone = isAlone ? faces(scene) : null;

        if (alone) {
            return alone;
        }

        if (window && may.stack(fromSec)) {
            const fact = { box: window, fromSec, toSec };
            const moving = may.breathe?.(fromSec)
                ? breathingStacks({ facts, fact, source, canvas, cutOut: scene.cutOut }, breathing)
                : null;
            return moving ?? [steady(scene)];
        }

        const heights = headsIn(facts, fromSec, toSec).map((head) => head.box.height);
        const isPerson = (heights.sort((a, b) => a - b)[heights.length >> 1] ?? 0) >= MIN_PERSON_HEAD;

        if (isPerson && may.head(fromSec)) {
            const { camera } = scene.boxes;
            const room = head?.room ?? null;
            // The face alone is too narrow for a head with a cap and headphones, unless a person wants it like that or
            // steers the camera on it.
            const needsRoom = room === null && isUsual && !wishes?.alone && isFull(camera);
            const isWide =
                room !== null
                    ? room > shown
                    : needsRoom &&
                      camera &&
                      isTooWide({ facts, span: scene, box: camera, shown, everybody: head?.everybody });
            const roomy = room === null ? scene : { ...scene, values: { ...scene.values, room } };
            const { people } = scene;
            // Two people who are small in one wide picture are large in a half each.
            const isPair = needsRoom && (head?.everybody ?? true) && people && people.reach > shown;

            if (isPair && areWorthHalves(people)) {
                return [as(scene, "two-people")];
            }

            return isWide ? [as(roomy, "camera-wide")] : [{ kind: "head", fromSec, toSec }];
        }

        // A stretch without the camera between two with it: the game fills the picture, or a page is shown whole.
        if (hasStack && !scene.boxes.camera && may.stack(fromSec)) {
            const full = as(scene, "game-full");
            const [game] = partsOf(full);
            return [game && isPage(facts, scene, game.source) ? as(scene, "whole") : full];
        }

        return [{ kind: "source", fromSec, toSec }];
    });
    return laid.map((span) => viewed(keepingAll(span)));
}

/** How many of the people in the camera a stretch cuts away. The best of its pictures of the camera counts. */
export function personsCutBy(facts: FactsFile, span: LayoutSpan, camera: Box): number {
    const parts = partsOf(span).filter(({ role }) => role !== "backdrop" && role !== "cover");
    const cameras = parts.filter(({ part }) => part.startsWith("camera"));
    // Beside a large camera, the same people very small in the whole picture are no help.
    const shown = cameras.length > 0 ? cameras : parts.filter(({ source }) => overlaps(source, camera));

    // The camera of a followed head moves with the one who speaks, and whether it is wide enough is decided before.
    if (shown.length === 0) {
        return 0;
    }

    return personsIn(facts, span, camera).filter((person) => shown.every(({ source }) => cutBy([person], source) > 0))
        .length;
}

const overlaps = (a: Box, b: Box) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/**
 * The part of a layout that shows the streamer: his camera, or of two people the one whose part `box` stands in. Null
 * when the layout has no part of its own for him.
 */
export function cameraPart(span: LayoutSpan | undefined, box?: Box): PlacedPart | null {
    const parts = partsOf(span);
    const people = parts.filter(({ part }) => isPerson(part));

    if (people.length === 0 || !box) {
        return people.at(-1) ?? parts.findLast(({ part }) => part === "camera") ?? null;
    }

    const { x, y } = middleOf(box);
    const away = ({ source }: PlacedPart) =>
        Math.hypot(x - clamp(x, source.x, source.x + source.width), y - clamp(y, source.y, source.y + source.height));
    // The two pictures can overlap a little: then it is the one in whose middle he stands.
    const aside = ({ source }: PlacedPart) => Math.abs(x - middleOf(source).x);
    return people.sort((a, b) => away(a) - away(b) || aside(a) - aside(b))[0];
}

/** Each of two people has a part of his own here, so a close picture of one takes nothing from the other. */
export const hasHalf = (span: LayoutSpan | undefined): boolean => partsOf(span).some(({ part }) => isPerson(part));

/** The part of the source that shows the streamer's camera in this stretch, when the layout has it as a part. */
export const cameraIn = (span: LayoutSpan | undefined, box?: Box): Box | null => cameraPart(span, box)?.source ?? null;

export function layoutAt(layout: readonly LayoutSpan[], atSec: number): LayoutSpan | undefined {
    return layout.find((span) => atSec >= span.fromSec && atSec < span.toSec) ?? layout.at(-1);
}

/** What the picture shows of a box, so that its middle is a place in the picture too. */
function inside({ x, y, width, height }: Box): Box {
    const [left, top] = [clamp(x, 0, 1), clamp(y, 0, 1)];
    return { x: left, y: top, width: clamp(x + width, 0, 1) - left, height: clamp(y + height, 0, 1) - top };
}

/** Where a box of the source stands in the finished picture, 0..1 of the canvas. */
export function onCanvas({
    box,
    span,
    source,
    canvas,
}: {
    box: Box;
    span: LayoutSpan | undefined;
    source: Size;
    canvas: Size;
}): Box {
    const parts = partsOf(span);

    if (parts.length > 0) {
        // A head that leans out of the part that shows is still nearest to it.
        const person = cameraPart(span, box);
        const at =
            person && isPerson(person.part)
                ? placedOn([person], box, person.part)
                : (placedOn(parts, box, "camera") ?? placedOn(parts, box));
        return at ? inside(at) : { ...box, width: 0, height: 0 };
    }

    if (span?.kind === "head") {
        // The picture fills the height, and the camera keeps the head in its place as far as the edge allows.
        const { width, height, top } = headWindow({ source, canvas, view: span.view });
        const left = clamp(middleOf(box).x - width * (0.5 + (span.view?.aside ?? 0)), 0, 1 - width);
        return inside({
            x: (box.x - left) / width,
            y: (box.y - top) / height,
            width: box.width / width,
            height: box.height / height,
        });
    }

    return box;
}
