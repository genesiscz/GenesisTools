import { z } from "zod";
import { CLIP_FORMAT } from "../clip-format";
import type { ClipState } from "../clip-state";
import { clamp, cropOf, middleOf, WHOLE } from "../crop";
import { type Box, boxSchema } from "../facts";
import type { LayoutSpan } from "../layout";
import { effectParamSchema, type ParamValues, paramValuesSchema, resolveValues } from "../params";
import { type Stage, setStage } from "../stage";
import { type ArrangeInput, headIn, layOut, type PlacedPart, partsOf, placedOn } from "./arrange";
import { isWholePicture, placeName, sceneTitle } from "./choose";
import { isTooWide } from "./head-room";
import {
    isFull,
    isPerson,
    LAYOUT_IDS,
    type LayoutId,
    layoutsFor,
    needsOf,
    PART_TITLES,
    PARTS,
    partBoxesSchema,
} from "./layouts";
import type { SceneSpan } from "./spans";
import { blockedHere } from "./speaker";

/** Scenes and layouts as a window shows them: plain boxes, so that it can draw every layout from one source frame. */

export const shownPartSchema = z.object({
    id: z.enum(PARTS),
    title: z.string(),
    /** What the layout shows of the source, 0..1. It has the shape of `canvas`. */
    source: boxSchema,
    /** Where that stands in the finished picture, 0..1. */
    canvas: boxSchema,
    shape: z.enum(["rect", "rounded", "circle"]),
    /** A soft copy that only fills the canvas. */
    soft: z.boolean(),
    /** It lies on another part. */
    over: z.boolean(),
    /** Its box in the source can have any shape: the finished picture follows it. */
    anyShape: z.boolean(),
});
export type ShownPart = z.infer<typeof shownPartSchema>;

export const shownLayoutSchema = z.object({
    id: z.enum(LAYOUT_IDS),
    title: z.string(),
    about: z.string(),
    /** The boxes that it needs. */
    needs: z.array(z.enum(PARTS)),
    /** Why this stretch cannot have it, in words for a person. */
    blocked: z.string().nullable(),
    /** From the bottom to the top; empty when it is blocked. */
    parts: z.array(shownPartSchema),
    /** What can be changed beside the boxes, and what it is set to here. */
    params: z.array(effectParamSchema),
    values: paramValuesSchema,
    /** What a careful editor would say about it here: a face under the buttons of the apps, a soft camera. */
    warnings: z.array(z.string()),
});
export type ShownLayout = z.infer<typeof shownLayoutSchema>;

export const shownSceneSchema = z.object({
    id: z.string(),
    fromSec: z.number(),
    toSec: z.number(),
    /** A second that shows the scene well: the middle of it, away from both changes. */
    atSec: z.number(),
    /** The layout that this stretch has now. */
    layout: z.enum(LAYOUT_IDS),
    /** A person chose it, here or for this streamer. Else the look of the clip decides. */
    chosen: z.boolean(),
    values: paramValuesSchema,
    /** Where each part stands in the source; null: not in the picture. */
    boxes: partBoxesSchema,
    /** The same as it was found, for "back to the border of the camera". */
    found: partBoxesSchema,
    /** The boxes that a person drew. */
    byHand: z.array(z.enum(PARTS)),
    /** The head as it usually stands in the source, with hair or a cap. */
    head: boxSchema.nullable(),
    /** What stands still over the game: a goal, a chat, a map. */
    overlays: z.array(boxSchema),
    /** 0..1: how sure the boxes are. */
    sure: z.number(),
    /** One sentence for the mark on the timeline. */
    say: z.string(),
    by: z.enum(["found", "remembered", "hand"]),
    /** A scene of this streamer that is known from earlier clips. */
    known: z.object({ id: z.string(), title: z.string() }).nullable(),
});
export type ShownScene = z.infer<typeof shownSceneSchema>;

/**
 * What the layout of a stretch is called when the look of the clip chose it. It is always one that can be there: a page
 * draws it.
 */
function layoutNow(state: ClipState, stage: Stage, { fromSec, toSec, boxes }: SceneSpan): LayoutId {
    const middle = (fromSec + toSec) / 2;
    const span = stage.layout.find((item) => middle >= item.fromSec && middle < item.toSec);

    // A part that has the whole height is what the picture shows, whatever the layout under it is called.
    if (span?.kind === "stack" && span.seam >= 1) {
        return "camera-full";
    }

    if (span?.layout) {
        return span.layout;
    }

    if (span?.kind === "stack") {
        return span.swapped ? "camera-below" : "split";
    }

    if (span?.kind === "head") {
        return "camera-full";
    }

    // A drawn video and a full one of many clips have the shape of the clip already: nothing is cut out of a stream.
    const origin = state.clip?.origin?.kind;
    const isMade = origin === "studio" || origin === "compilation";

    // Nobody arranged it: the effect "The whole picture" shows all of it, else the middle fills the picture.
    if (isMade || stage.look.layout === "whole" || isWholePicture(state)) {
        return "whole";
    }

    return boxes.game ? "game-full" : "camera-full";
}

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** What happened at the start of a stretch, for a person who looks at the timeline. */
function sayOf(span: SceneSpan, before: SceneSpan | undefined): string {
    const camera = span.boxes.camera ?? null;

    if (!before) {
        return sceneTitle(camera);
    }

    const place = camera && !isFull(camera) ? ` (${placeName(camera)})` : "";
    const sentences: Record<SceneSpan["ended"], string> = {
        "camera-moved": camera ? `The camera moves${place}` : "The camera moves",
        "camera-grew": isFull(camera) ? "The camera fills the picture" : `The camera gets larger${place}`,
        "camera-shrank": `The camera gets smaller${place}`,
        "camera-gone": "The camera goes away",
        "camera-came": isFull(camera) ? "The camera comes and fills the picture" : `The camera comes${place}`,
        "scene-changed": `Another scene: ${lower(sceneTitle(camera))}`,
        "game-paused": "The game is on pause",
        "game-went-on": "The game goes on",
        "clip-ended": sceneTitle(camera),
    };
    return sentences[before.ended];
}

/** The part of a stretch in which no change is near. */
const AWAY_SEC = 0.3;

export function shownScenes(state: ClipState): ShownScene[] {
    const stage = setStage(state.input);
    return stage.scenes.map((span, index): ShownScene => {
        const camera = span.boxes.camera ?? null;
        const { fromSec, toSec, id, boxes, found, byHand, overlays, sure, by, known, values } = span;
        return {
            id,
            fromSec,
            toSec,
            atSec: Math.round(clamp((fromSec + toSec) / 2, fromSec + AWAY_SEC, Math.max(fromSec, toSec)) * 1000) / 1000,
            layout: layoutNow(state, stage, span),
            chosen: span.layout !== null,
            values,
            boxes,
            found,
            byHand,
            head: camera ? headIn(stage.facts, span, camera) : null,
            overlays,
            sure,
            say: sayOf(span, stage.scenes[index - 1]),
            by,
            known,
        };
    });
}

/** Above this the camera is drawn so much larger than it is that everybody sees it. */
const SOFT_TIMES = 4.5;
/** The parts of the picture where every app lays its own things: the tabs, the buttons on the right, the caption. */
const APPS: ReadonlyArray<{ box: Box; name: string }> = [
    { box: { x: 0, y: 0, width: 1, height: 0.055 }, name: "the row of tabs at the top" },
    { box: { x: 0.84, y: 0.46, width: 0.16, height: 0.36 }, name: "the buttons on the right" },
    { box: { x: 0, y: 0.83, width: 1, height: 0.17 }, name: "the caption of the post" },
];

function warningsOf(
    parts: readonly PlacedPart[],
    {
        stage,
        span,
        head,
        state,
        isCut,
    }: { stage: Stage; span: SceneSpan; head: Box | null; state: ClipState; isCut: boolean }
): string[] {
    const { source, canvas } = state.input.context;
    const camera = parts.findLast(({ part }) => part === "camera");
    const people = parts.filter(({ part }) => isPerson(part));
    const face = head && placedOn(parts, head, "camera");
    const faces =
        people.length > 0
            ? people.flatMap((person) => {
                  const own = headIn(stage.facts, span, person.source);
                  return (own && placedOn([person], own, person.part)) ?? [];
              })
            : face
              ? [face]
              : [];
    // The apps lay their things over an upright picture only.
    const apps = (state.input.context.format ?? CLIP_FORMAT) === CLIP_FORMAT ? APPS : [];
    const under = apps.filter(({ box }) =>
        faces.some((face) => {
            const width = Math.min(face.x + face.width, box.x + box.width) - Math.max(face.x, box.x);
            const height = Math.min(face.y + face.height, box.y + box.height) - Math.max(face.y, box.y);
            return Math.max(0, width) * Math.max(0, height) > 0.25 * face.width * face.height;
        })
    );
    const times = Math.max(
        0,
        ...(people.length > 0 ? people : camera ? [camera] : []).map(
            (part) => (part.canvas.width * canvas.width) / (part.source.width * source.width)
        )
    );
    return [
        ...under.map(({ name }) => `The face stands under ${name} of the apps.`),
        ...(isCut ? ["His head is wider than the picture, so his cap or his headphones are cut."] : []),
        ...(times > SOFT_TIMES ? [`The camera is drawn ${times.toFixed(0)} times larger, so it looks soft.`] : []),
    ];
}

/** The camera that follows a head shows this part of the picture most of the time. */
function followed(head: Box | null, state: ClipState): PlacedPart[] {
    const { source, canvas } = state.input.context;
    const whole = { x: 0, y: 0, width: 1, height: 1 };
    const crop = cropOf({
        within: whole,
        aspect: canvas.width / canvas.height,
        centre: head ? middleOf(head) : { x: 0.5, y: 0.5 },
        source,
    });
    return [{ part: "camera", source: crop, canvas: whole, shape: "rect" }];
}

/** The parts that a page draws. A picture without parts of its own is the camera on the head, or the whole stream. */
function shownParts(plan: LayoutSpan, state: ClipState, head: Box | null): PlacedPart[] {
    return plan.kind === "head"
        ? followed(head, state)
        : plan.kind === "source"
          ? [{ part: "picture", source: WHOLE, canvas: WHOLE, shape: "rect" }]
          : partsOf(plan);
}
/** A layout as it looks in the middle of a stretch. One that cuts between two people shows one of them there. */
function shownOf(input: ArrangeInput): LayoutSpan {
    const { fromSec, toSec } = input.span;
    const middle = (fromSec + toSec) / 2;
    const spans = layOut(input);
    return spans.find((span) => middle >= span.fromSec && middle < span.toSec) ?? spans[0];
}

/** What a control that the tool decides about stands at, so that a slider starts there. */
function valuesNow(values: ParamValues, plan: LayoutSpan | null, camera: Box | null | undefined): ParamValues {
    if (values.height === null && plan?.kind === "stack") {
        return { ...values, height: plan.seam };
    }

    const shown = values.room === null && plan ? partsOf(plan).findLast(({ part }) => part === "camera") : undefined;
    return shown && camera ? { ...values, room: Math.round((shown.source.width / camera.width) * 100) / 100 } : values;
}

/** Every layout of the list for one stretch, worked out: which parts it shows, where, and what is wrong with it. */
export function shownLayouts(
    state: ClipState,
    spanId?: string,
    atSec?: number
): { span: string; layouts: ShownLayout[] } {
    const stage = setStage(state.input);
    const span =
        stage.scenes.find((item) =>
            spanId ? item.id === spanId : (atSec ?? 0) >= item.fromSec && (atSec ?? 0) < item.toSec
        ) ?? (spanId ? undefined : stage.scenes.at(-1));

    if (!span) {
        throw new Error(`No stretch ${spanId} in this clip. It has ${stage.scenes.map((item) => item.id).join(", ")}`);
    }

    const now = layoutNow(state, stage, span);
    const middle = (span.fromSec + span.toSec) / 2;
    const standing = stage.layout.find((item) => middle >= item.fromSec && middle < item.toSec);
    const { camera } = span.boxes;
    const head = camera ? headIn(stage.facts, span, camera) : null;
    const { source, canvas, format = CLIP_FORMAT } = state.input.context;
    const shown = (canvas.width / canvas.height) * (source.height / source.width);
    const isWide = isFull(camera) && camera ? isTooWide({ facts: stage.facts, span, box: camera, shown }) : false;
    return {
        span: span.id,
        layouts: layoutsFor(format).map((row): ShownLayout => {
            const blocked = blockedHere(row, span.boxes, stage.facts, span);
            const own: ParamValues = row.id === now || span.layout === row.id ? span.values : {};
            const values = resolveValues(row.params, own);
            // A picture that nobody arranged stands as it came and names no parts, so its layout is worked out like the others.
            const stands = row.id === now && standing && standing.kind !== "source" ? standing : null;
            const plan = blocked
                ? null
                : (stands ??
                  shownOf({
                      row,
                      boxes: span.boxes,
                      byHand: new Set(span.byHand),
                      values: own,
                      facts: stage.facts,
                      span,
                      cutOut: span.cutOut,
                      people: span.people,
                      source: state.input.context.source,
                      canvas: state.input.context.canvas,
                  }));
            const parts = plan ? shownParts(plan, state, head) : [];
            return {
                id: row.id,
                title: row.title,
                about: row.about,
                needs: needsOf(row),
                blocked,
                parts: parts.map((item) => ({
                    id: item.part,
                    title: PART_TITLES[item.part],
                    source: item.source,
                    canvas: item.canvas,
                    shape: item.shape,
                    soft: item.role !== undefined,
                    over: row.cards.some((card) => card.part === item.part),
                    anyShape: row.bands.some((band) => band.height === "whole" && band.parts.includes(item.part)),
                })),
                params: [...row.params],
                values: valuesNow(values, plan, camera),
                warnings: warningsOf(parts, { stage, span, head, state, isCut: row.id === "camera-full" && isWide }),
            };
        }),
    };
}
