import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { focusAt } from "@genesiscz/utils/recording-editor/focus-track";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { planCamera } from "../camera-path";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { Box, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { clamp, cropOf, headWindow, layoutAt, middleOf, partsOf } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import type { ClipContext, Variant } from "../proposals";
import { LOW_ZONE, SAFE_ZONE } from "../safe-zone";
import type { Tracked } from "../tracked";
import { sec } from "./make";

type ShapeOp = Extract<EditOp, { op: "shape" }>;

const YELLOW = "#FFD60A";
/** Around the thing, so that the line does not lie on it. */
const AROUND = 0.15;
/** Less movement than this between two kept places does not show; the whole path would be 15 keys a second. */
const KEEP_STEP = 0.0015;

const PARAMS = defineParams([
    {
        id: "size",
        label: "Size of the circle",
        kind: "number",
        min: 0.7,
        max: 3,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
        part: "size",
        versions: ["circle"],
    },
    { id: "color", label: "Colour", kind: "color", default: YELLOW, main: true },
    {
        id: "line",
        label: "How thick the line is",
        kind: "number",
        min: 0.003,
        max: 0.03,
        step: 0.001,
        unit: "percent",
        default: 0.009,
        main: true,
    },
    {
        id: "arrow",
        label: "Length of the arrow",
        kind: "number",
        min: 0.08,
        max: 0.4,
        step: 0.01,
        unit: "percent",
        default: 0.2,
        versions: ["arrow"],
    },
    { id: "follow", label: "The view goes with it", kind: "switch", default: true },
    { id: "when", label: "When it shows", kind: "span", minSec: 0.3, maxSec: 60, default: null },
]);
/** The thing has to be in view for this share of its time, or the view goes with it. */
const MOSTLY = 0.85;
const MIN_FOLLOW_SEC = 0.8;

const round = (value: number) => Math.round(clamp(value, 0, 1) * 10_000) / 10_000;

function around({ x, y, width, height }: Box, times: number): Box {
    // Twice the size is as much more room on each side as half of the thing.
    const more = AROUND + (times - 1) / 2;
    const left = round(x - width * more);
    const top = round(y - height * more);
    return {
        x: left,
        y: top,
        width: round(Math.min(1 - left, width * (1 + 2 * more))),
        height: round(Math.min(1 - top, height * (1 + 2 * more))),
    };
}

/** The place at each moment as the mean of its neighbours: a tracker trembles by a pixel or two, and a line shows it. */
function calmKeys({ keys }: Tracked, times: number): Array<Box & { at: number }> {
    const calm = keys.map(({ atSec }, index) => {
        const near = keys.slice(Math.max(0, index - 2), index + 3).map((key) => key.box);
        const mean = (side: keyof Box) => near.reduce((sum, box) => sum + box[side], 0) / near.length;
        const box = around({ x: mean("x"), y: mean("y"), width: mean("width"), height: mean("height") }, times);
        return { at: sec(atSec), ...box };
    });
    return calm.filter((key, index) => {
        const before = calm[index - 1];
        return (
            !before ||
            index === calm.length - 1 ||
            Math.hypot(key.x - before.x, key.y - before.y) > KEEP_STEP ||
            index % 5 === 0
        );
    });
}

/** The arrow comes from the side that has more room, and from above where it can, because hands and bodies are below. */
function arrowTo(box: Box, { source }: Pick<ClipContext, "source">, length: number) {
    const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const side = ((length * source.height) / source.width) * (middle.x < 0.5 ? 1 : -1);
    const down = middle.y > length * 1.6 ? -length : length;
    const end = { x: round(middle.x), y: round(middle.y) };
    return { start: { x: round(middle.x + side * 0.7), y: round(middle.y + down) }, end };
}

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const WHOLE: Box = { x: 0, y: 0, width: 1, height: 1 };

/** The larger part of the picture above or below the webcam, when the thing stands in it: nobody needs the face twice. */
function besideWebcam(webcam: Box | undefined, thing: { y: number }): Box {
    if (!webcam) {
        return WHOLE;
    }

    const above = { ...WHOLE, height: webcam.y };
    const below = { ...WHOLE, y: webcam.y + webcam.height, height: 1 - webcam.y - webcam.height };
    const free = above.height > below.height ? above : below;
    return thing.y > free.y && thing.y < free.y + free.height ? free : WHOLE;
}

/**
 * The part of the canvas in which a thing is seen: where its picture stands, without the buttons on the right and the
 * name and caption of a post in the lowest fifth. A zone that a person chose counts as he chose it.
 */
function seenZone(at: Box, { safeZone = SAFE_ZONE }: Pick<ClipContext, "safeZone">): Box {
    const zone = safeZone === SAFE_ZONE ? LOW_ZONE : safeZone;
    const x = Math.max(at.x, zone.x);
    const y = Math.max(at.y, zone.y);
    const width = Math.min(at.x + at.width, zone.x + zone.width) - x;
    const height = Math.min(at.y + at.height, zone.y + zone.height) - y;
    return width > 0 && height > 0 ? { x, y, width, height } : at;
}

/**
 * The layout often cuts away the side on which the thing stands, or an app lays its buttons over it. Then the place of
 * the game (or of the whole picture, when the camera is on the head) goes with the thing for that time.
 */
function followOps(tracked: Tracked, facts: FactsFile, context: ClipContext): EditOp[] {
    const span = layoutAt(context.layout, tracked.fromSec);
    const { source, canvas } = context;

    // A face that fills the picture leaves no game to follow anything in.
    const parts = partsOf(span);
    const game = parts.find(({ part }) => part === "game" || part === "picture");

    if (!span || span.kind === "source" || (parts.length > 0 && !game)) {
        return [];
    }

    const at = game?.canvas ?? WHOLE;
    const aspect = (canvas.width * at.width) / (canvas.height * at.height);
    const shown = (canvas.width / canvas.height) * (source.height / source.width);
    const camera = span.kind === "head" ? planCamera({ facts, shown, spans: context.layout })?.keys : undefined;
    const width = game
        ? game.source.width
        : headWindow({ source, canvas, view: span.kind === "head" ? span.view : undefined }).width;
    const zone = seenZone(at, context);
    const isSeen = (thing: { x: number; y: number }, view: Box) => {
        const x = at.x + ((thing.x - view.x) / view.width) * at.width;
        const y = at.y + ((thing.y - view.y) / view.height) * at.height;
        return x > zone.x && x < zone.x + zone.width && y > zone.y && y < zone.y + zone.height;
    };
    const shows = tracked.keys.map(({ atSec, box }) => {
        const x = game
            ? game.source.x
            : clamp((camera && focusAt(camera, atSec * 1e6)?.x) ?? 0.5, width / 2, 1 - width / 2) - width / 2;
        const isWhole = box.x > x && box.x + box.width < x + width;
        return { isWhole, isSeen: isWhole && isSeen(middleOf(box), { ...(game?.source ?? WHOLE), x, width }) };
    });
    const isMostly = (what: "isWhole" | "isSeen") =>
        shows.filter((key) => key[what]).length >= tracked.keys.length * MOSTLY;
    const toSec = Math.min(tracked.toSec, span.toSec);

    if (isMostly("isSeen") || toSec - tracked.fromSec < MIN_FOLLOW_SEC) {
        return [];
    }

    const webcam = factsOf(facts, "webcam-box").find(
        (fact) => fact.fromSec <= tracked.fromSec && fact.toSec > tracked.fromSec
    )?.box;
    const within = besideWebcam(webcam, middleOf(tracked.keys[0].box));
    const place = { x: sec(at.x + at.width / 2), y: sec(at.y + at.height / 2), width: at.width };
    // The thing goes to the middle of what is seen, 0..1 of its own picture.
    const goal = {
        x: (zone.x + zone.width / 2 - at.x) / at.width,
        y: (zone.y + zone.height / 2 - at.y) / at.height,
    };
    // A calm view: the mean of about a second, and not every step of the thing.
    const steps = tracked.keys
        .filter((_, index) => index % 3 === 0 || index === tracked.keys.length - 1)
        .map(({ atSec }) => {
            const near = tracked.keys
                .filter((key) => Math.abs(key.atSec - atSec) <= 0.5)
                .map((key) => middleOf(key.box));
            const centre = { x: mean(near.map(({ x }) => x)), y: mean(near.map(({ y }) => y)) };
            const crop = cropOf({ within, aspect, centre, source });
            const x = clamp(centre.x - goal.x * crop.width, within.x, within.x + within.width - crop.width);
            const y = clamp(centre.y - goal.y * crop.height, within.y, within.y + within.height - crop.height);
            return { atUs: Math.round(atSec * 1e6), ...place, centre, crop: { ...crop, x: round(x), y: round(y) } };
        });

    // A closer view that leaves the thing behind the caption all the same would only be a zoom that nobody asked for.
    if (isMostly("isWhole") && !steps.every(({ centre, crop }) => isSeen(centre, crop))) {
        return [];
    }

    const track = steps.map(({ centre: _centre, ...step }) => step);
    return [
        {
            op: "layerAdd",
            kind: "video",
            source: "movie",
            name: "Follow the thing",
            startUs: Math.round(tracked.fromSec * 1e6),
            endUs: Math.round(toSec * 1e6),
            ...place,
            crop: track[0].crop,
            track,
        },
    ];
}

const pointed = defineFact<Tracked>({
    id: "pointed-at",
    phrase: "you pointed at a thing and it could be followed",
    none: "you have not pointed at anything in this clip yet",
    find: ({ facts }) =>
        factsOf(facts, "tracked").map((tracked) => ({
            fromSec: tracked.fromSec,
            toSec: tracked.toSec,
            peakSec: tracked.fromSec,
            // A person asked for it with a click, so nothing that the director found goes before it.
            score: 1,
            sure: 1,
            say: `you pointed at it at ${clockAt(tracked.fromSec)} and it was followed for ${(tracked.toSec - tracked.fromSec).toFixed(1)} s (certainty ${Math.round(tracked.score * 100)}%)`,
            data: tracked,
        })),
});

export class TrackedMark extends ClipEffect<typeof PARAMS> {
    readonly id = "tracked-mark";
    readonly title = "Arrow or circle that follows";
    readonly about =
        `A circle or an arrow goes with the thing that you pointed at: ${toolCommand("clips point")} <clip> --at x,y,sec.`;
    readonly group = "picture";
    readonly worth = 1;
    // Each click is a wish of its own, and two marks may stand at one time.
    readonly limits = { perClip: 6, apartSec: 0, notWith: [], overlap: true };
    readonly params = PARAMS;
    readonly when = pointed;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const tracked = pointed.of(moment);

        if (!tracked) {
            return refuse("point at a thing first, then a mark can follow it");
        }

        const during = own.when ?? { fromSec: tracked.fromSec, toSec: tracked.toSec };
        const track = calmKeys(tracked, own.size);
        const [first] = track;
        const base = {
            op: "shape",
            from: sec(during.fromSec),
            to: sec(during.toSec),
            color: own.color,
            width: own.line,
            track,
        } as const;
        const circle: ShapeOp = {
            ...base,
            kind: "circle",
            start: { x: first.x, y: first.y },
            end: { x: round(first.x + first.width), y: round(first.y + first.height) },
        };
        const arrow: ShapeOp = { ...base, kind: "arrow", ...arrowTo(first, context, own.arrow) };
        const follow = own.follow ? followOps(tracked, facts, context) : [];
        const why = `because ${moment.say}`;
        const moves =
            follow.length > 0
                ? " The layout cuts it away there, or an app covers it, so the view goes with it too."
                : "";
        const variants: Variant[] = [
            {
                id: "circle",
                title: "Circle",
                reason: `A circle goes with it, ${why}.${moves}`,
                ops: [...follow, circle],
            },
            { id: "arrow", title: "Arrow", reason: `An arrow points at it, ${why}.${moves}`, ops: [...follow, arrow] },
        ];
        return {
            ops: variants[0].ops,
            does: "",
            reason: variants[0].reason,
            ...during,
            values: { when: during },
            variants,
        };
    }
}

export const trackedMark = new TrackedMark();
