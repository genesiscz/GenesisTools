import { z } from "zod";
import { clamp, sharedArea, WHOLE } from "../crop";
import { type Box, boxSchema, type FactOf, type FactsFile, factsOf } from "../facts";
import { insideOf, pictureIn } from "../game-view";
import { median } from "../motion";
import { type ParamValues, paramValuesSchema } from "../params";
import {
    blockedBy,
    isFull,
    LAYOUT_IDS,
    type LayoutId,
    layoutRow,
    PARTS,
    type Part,
    type PartBoxes,
    partBoxesSchema,
} from "./layouts";
import { type FoundPeople, type PeopleFrame, partsOfPeople, peopleFound, sideAbove } from "./side-by-side";

type SceneFact = FactOf<"scene">;
export type SceneEnd = SceneFact["ended"];

/** What a person chose for a stretch of one clip. A choice finds its stretch again by time, also after a new scan. */
export const sceneChoiceSchema = z.object({
    fromSec: z.number().nonnegative(),
    toSec: z.number().positive(),
    boxes: partBoxesSchema.optional(),
    layout: z.enum(LAYOUT_IDS).nullable().optional(),
    values: paramValuesSchema.optional(),
});
export type SceneChoice = z.infer<typeof sceneChoiceSchema>;

/** What a person did to the changes between two scenes, in the order in which he did it. */
export const sceneChangeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("add"), atSec: z.number().nonnegative() }),
    z.object({ kind: z.literal("remove"), atSec: z.number().nonnegative() }),
    z.object({ kind: z.literal("move"), atSec: z.number().nonnegative(), toSec: z.number().nonnegative() }),
]);
export type SceneChange = z.infer<typeof sceneChangeSchema>;

/** Everything that a person chose about the scenes of one clip. */
export const clipScenesSchema = z.object({
    choices: z.array(sceneChoiceSchema).default([]),
    changes: z.array(sceneChangeSchema).default([]),
});
export type ClipScenes = z.infer<typeof clipScenesSchema>;

/** A scene that this streamer had before, known again by the place of its fixed parts. */
export const knownSceneSchema = z.object({
    id: z.string(),
    title: z.string(),
    /** As it was found; the whole picture for a camera that fills it. */
    camera: boxSchema.nullable(),
    still: z.array(boxSchema).default([]),
    /** What a person corrected. It wins over what is found. */
    boxes: partBoxesSchema.default({}),
    layout: z.enum(LAYOUT_IDS).nullable().default(null),
    values: paramValuesSchema.default({}),
    /** In how many clips it was seen, and when last. */
    clips: z.number().int().nonnegative().default(1),
    seenAt: z.string(),
});
export type KnownScene = z.infer<typeof knownSceneSchema>;

/** A stretch of the clip in which the streamer's picture is arranged in one way. */
export interface SceneSpan {
    id: string;
    fromSec: number;
    toSec: number;
    /** What counts: a person's box, else the remembered one, else the found one. */
    boxes: PartBoxes;
    found: PartBoxes;
    /** Parts whose box a person drew, here or for this streamer. */
    byHand: Part[];
    /** The two people in the camera, when it holds two. */
    people?: FoundPeople;
    /** Overlays that stand still: a goal, a chat, a map. */
    overlays: Box[];
    /** 0..1. */
    sure: number;
    /** He stands in front of the game without a window around him. */
    cutOut: boolean;
    /** The game is on pause, so only the camera is worth a look. */
    paused: boolean;
    ended: SceneEnd;
    /** Who decided about the boxes. */
    by: "found" | "remembered" | "hand";
    known: Pick<KnownScene, "id" | "title"> | null;
    /** Null: the look of the clip decides. */
    layout: LayoutId | null;
    values: ParamValues;
}

export interface SpanInput {
    facts: FactsFile;
    choices?: readonly SceneChoice[];
    changes?: readonly SceneChange[];
    known?: readonly KnownScene[];
    /** Absent: nobody asks for the boxes of single people. */
    frame?: PeopleFrame;
}

/** A change that a person moved or took away is the one next to the second that he named. */
const NEAR_SEC = 0.75;
/** A head this tall fills the picture. Only for clips that were scanned before scenes were. */
const FULL_HEAD = 0.15;

interface Stretch {
    fromSec: number;
    toSec: number;
    camera: Box | null;
    second: Box | null;
    overlays: Box[];
    cutOut: boolean;
    paused: boolean;
    sure: number;
    ended: SceneEnd;
}

/** The scenes of an old scan: the windows of the webcam, and what lies between them. */
function fromWindows(facts: FactsFile): Stretch[] {
    const stretches: Stretch[] = [];
    let at = 0;
    const add = (fromSec: number, toSec: number, camera: Box | null, sure: number) => {
        if (toSec - fromSec > 0.05) {
            stretches.push({
                fromSec,
                toSec,
                camera,
                second: null,
                overlays: [],
                cutOut: false,
                paused: false,
                sure,
                ended: "scene-changed",
            });
        }
    };
    const between = (fromSec: number, toSec: number) => {
        const heads = factsOf(facts, "head").filter(({ atSec }) => atSec >= fromSec && atSec <= toSec);
        const isTall = heads.length > 0 && median(heads.map(({ box }) => box.height)) >= FULL_HEAD;
        add(fromSec, toSec, isTall ? WHOLE : null, 0.5);
    };

    for (const { fromSec, toSec, box, score } of factsOf(facts, "webcam-box").sort((a, b) => a.fromSec - b.fromSec)) {
        if (fromSec >= at - 0.05) {
            between(at, fromSec);
            add(Math.max(at, fromSec), toSec, box, score);
            at = toSec;
        }
    }

    between(at, facts.durationSec);
    return stretches.map((stretch, index) =>
        index === stretches.length - 1 ? { ...stretch, ended: "clip-ended" } : stretch
    );
}

const lengthOf = ({ fromSec, toSec }: Pick<Stretch, "fromSec" | "toSec">) => toSec - fromSec;

/** The change next to a second: the index of the stretch that starts with it. */
function changeNear(list: readonly Stretch[], atSec: number): number | null {
    const near = list
        .slice(1)
        .map((stretch, index) => ({ index: index + 1, away: Math.abs(stretch.fromSec - atSec) }))
        .sort((a, b) => a.away - b.away)[0];
    return near && near.away <= NEAR_SEC ? near.index : null;
}

/** A person can make a scene shorter than the tool would, but not so short that it flashes. */
const SHORTEST_SEC = 0.4;

function withChanges(stretches: Stretch[], changes: readonly SceneChange[]): Stretch[] {
    let list = stretches;

    for (const change of changes) {
        if (change.kind === "add") {
            const { atSec } = change;
            list = list.flatMap((stretch) =>
                atSec > stretch.fromSec + SHORTEST_SEC && atSec < stretch.toSec - SHORTEST_SEC
                    ? [
                          { ...stretch, toSec: atSec, ended: "scene-changed" as const },
                          { ...stretch, fromSec: atSec },
                      ]
                    : [stretch]
            );
            continue;
        }

        const index = changeNear(list, change.atSec);

        if (index === null) {
            continue;
        }

        const before = list[index - 1];
        const after = list[index];

        if (change.kind === "remove") {
            const longer = lengthOf(before) >= lengthOf(after) ? before : after;
            const joined = { ...longer, fromSec: before.fromSec, toSec: after.toSec, ended: after.ended };
            list = [...list.slice(0, index - 1), joined, ...list.slice(index + 1)];
            continue;
        }

        const earliest = before.fromSec + SHORTEST_SEC;
        const latest = after.toSec - SHORTEST_SEC;

        // Two stretches that are too short together have no place for a change between them.
        if (earliest > latest) {
            continue;
        }

        const atSec = clamp(change.toSec, earliest, latest);
        list = list.map((stretch, place) =>
            place === index - 1
                ? { ...stretch, toSec: atSec }
                : place === index
                  ? { ...stretch, fromSec: atSec }
                  : stretch
        );
    }

    return list;
}

/** How many of the fixed parts of two scenes stand at the same place, 0..1; null when one of them has none. */
function sameParts(a: readonly Box[], b: readonly Box[]): number | null {
    if (a.length === 0 || b.length === 0) {
        return null;
    }

    const [few, many] = a.length <= b.length ? [a, b] : [b, a];
    return few.filter((box) => many.some((other) => sharedArea(box, other) >= 0.5)).length / few.length;
}

const SAME_WINDOW = 0.7;

/** The scene that was seen before with the same window, or with the same overlays when no window is there. */
export function knownScene<T extends Pick<KnownScene, "camera" | "still">>(
    known: readonly T[],
    seen: { camera: Box | null; still: readonly Box[] }
): T | null {
    const rated = known.flatMap((scene) => {
        const parts = sameParts(scene.still, seen.still);

        if (!scene.camera || !seen.camera) {
            return !scene.camera && !seen.camera && (parts ?? 0) >= 0.5 ? [{ scene, score: parts ?? 0 }] : [];
        }

        if (isFull(scene.camera) !== isFull(seen.camera)) {
            return [];
        }

        const window = isFull(scene.camera) ? 0.8 : sharedArea(scene.camera, seen.camera);
        const isOther = isFull(scene.camera) && parts !== null && parts < 0.3;
        return window >= SAME_WINDOW && !isOther ? [{ scene, score: window + 0.3 * (parts ?? 0.5) }] : [];
    });
    return rated.sort((a, b) => b.score - a.score)[0]?.scene ?? null;
}

/** The part of the shorter one that two stretches share. */
export const overlapOf = (a: Pick<Stretch, "fromSec" | "toSec">, b: Pick<Stretch, "fromSec" | "toSec">) =>
    Math.max(0, Math.min(a.toSec, b.toSec) - Math.max(a.fromSec, b.fromSec)) /
    Math.max(0.01, Math.min(lengthOf(a), lengthOf(b)));

/** Why the face cannot stand above a game: in every scene the camera is the whole picture. Null: it can, or nobody knows. */
export function noGameIn(input: SpanInput): string | null {
    const scenes = sceneSpans(input);
    const isAll = scenes.length > 0 && scenes.every(({ boxes }) => isFull(boxes.camera) && !boxes.game);
    return isAll ? blockedBy(layoutRow("split"), scenes[0].boxes) : null;
}

const given = (boxes: PartBoxes | undefined): Part[] => PARTS.filter((part) => boxes?.[part] !== undefined);

/** The scenes of a clip in time order, without a hole, with what is remembered and what a person chose. */
export function sceneSpans({ facts, choices = [], changes = [], known = [], frame }: SpanInput): SceneSpan[] {
    const scanned = factsOf(facts, "scene").sort((a, b) => a.fromSec - b.fromSec);
    const found: Stretch[] =
        scanned.length > 0
            ? scanned.map(({ second = null, cutOut = false, paused = false, ...fact }) => ({
                  ...fact,
                  second,
                  cutOut,
                  paused,
              }))
            : fromWindows(facts);

    const spans = withChanges(found, changes).map((stretch): SceneSpan => {
        const { fromSec, toSec, camera, second, overlays, cutOut, paused, sure, ended } = stretch;
        const own: PartBoxes = {
            camera,
            game: isFull(camera) ? null : pictureIn(facts, stretch),
            "camera-2": second,
            picture: pictureIn(facts, stretch),
        };
        const scene = knownScene(known, { camera, still: overlays });
        const choice = choices
            .map((item) => ({ item, shared: overlapOf(item, stretch) }))
            .filter(({ shared }) => shared >= 0.5)
            .sort((a, b) => b.shared - a.shared)[0]?.item;
        const drawn = given(choice?.boxes);
        const kept = given(scene?.boxes);
        return {
            id: `s${Math.round(fromSec * 10)}`,
            fromSec,
            toSec,
            boxes: { ...own, ...scene?.boxes, ...choice?.boxes },
            found: own,
            byHand: [...new Set([...kept, ...drawn])],
            overlays,
            sure: drawn.includes("camera") || kept.includes("camera") ? 1 : sure,
            cutOut,
            paused,
            ended,
            by: drawn.length > 0 ? "hand" : kept.length > 0 ? "remembered" : "found",
            known: scene ? { id: scene.id, title: scene.title } : null,
            layout: choice?.layout !== undefined ? choice.layout : (scene?.layout ?? null),
            values: { ...scene?.values, ...choice?.values },
        };
    });
    return frame ? withPeople(spans, facts, frame) : spans;
}

/** The stretches with a box for each of two people. Who stands above is one answer for the whole clip. */
function withPeople(spans: readonly SceneSpan[], facts: FactsFile, frame: PeopleFrame): SceneSpan[] {
    const { best } = frame;
    const most = best && spans.find((span) => overlapOf(span, best) >= 0.5);
    const above = most?.boxes.camera ? sideAbove(facts, most, most.boxes.camera, best) : "left";
    // A window stands there through several stretches. Whoever is away in one of them keeps his place in it.
    const isSame = (camera: Box, { boxes }: SceneSpan) =>
        !isFull(camera) && !boxes["camera-2"] && boxes.camera && sharedArea(boxes.camera, camera) > 0.95;
    return spans.map((span) => {
        const { camera, "camera-2": second } = span.boxes;

        if (!camera) {
            return span;
        }

        if (second) {
            // Each one has a camera of his own.
            const windowOf = (part: "camera" | "camera-2", box: Box) =>
                isFull(box) || span.byHand.includes(part) ? box : insideOf(box);
            const own = {
                "camera-person": windowOf("camera", camera),
                "camera-person-2": windowOf("camera-2", second),
            };
            return { ...span, boxes: { ...own, ...span.boxes }, found: { ...own, ...span.found } };
        }

        const standing = spans.filter((other) => other === span || isSame(camera, other));
        const people = peopleFound({ facts, spans: standing, camera, above, frame });
        const own = people && partsOfPeople(people);
        return people ? { ...span, people, boxes: { ...own, ...span.boxes }, found: { ...own, ...span.found } } : span;
    });
}
