import { CAPTION_BAND } from "../drawing";
import type { Box } from "./brush";
import { movingFrom } from "./camera";
import type { Clock } from "./clock";
import type { SceneValues } from "./data";
import { labelBox } from "./labels";
import { Played, type Shown } from "./played";
import { RULES } from "./rules";
import type { Seen } from "./seen";
import type { Size } from "./view";

/** What a viewer would not like in a scene, seen by code: it plays the scene and looks at every tenth of a second. */

const PICTURE: Size = { width: 1080, height: 1920 };
const STEP = 0.1;
/** Two lines of captions in the middle of their band. They are never wider than this. */
const CAPTIONS: Box = { left: 110, right: 970, top: CAPTION_BAND.from + 20, bottom: CAPTION_BAND.to - 36 };
/** A body is round, so its box is larger than what it hides. */
const HIDES = 0.7;

const areaOf = ({ left, right, top, bottom }: Box) => Math.max(0, right - left) * Math.max(0, bottom - top);
const common = (a: Box, b: Box): Box => ({
    left: Math.max(a.left, b.left),
    right: Math.min(a.right, b.right),
    top: Math.max(a.top, b.top),
    bottom: Math.min(a.bottom, b.bottom),
});
const shareOf = (face: Box, cover: Box) => areaOf(common(face, cover)) / Math.max(1, areaOf(face));
const smaller = ({ left, right, top, bottom }: Box): Box => {
    const [x, y] = [((right - left) * (1 - HIDES)) / 2, ((bottom - top) * (1 - HIDES)) / 2];
    return { left: left + x, right: right - x, top: top + y, bottom: bottom - y };
};

/** Two labels lie over each other: against the smaller of the two, whichever of them came first. */
export const liesOver = (a: Box, b: Box): boolean => Math.max(shareOf(a, b), shareOf(b, a)) > 0.12;

/** Seconds of each fault, by its sentence. */
class Watch {
    readonly long = new Map<string, number>();

    saw(fault: string, long = STEP): void {
        this.long.set(fault, (this.long.get(fault) ?? 0) + long);
    }

    longerThan(seconds: number): string[] {
        return [...this.long].filter(([, long]) => long > seconds).map(([fault]) => fault);
    }
}

function lookAt(shown: Shown, at: number, seen: readonly Seen[], watch: Watch): void {
    // The picture that a shot ends with stays in the eye.
    const isLast = at + STEP >= shown.stage.clock.seconds;
    const view = shown.viewAt(at);
    const words = shown.labels.flatMap((placed) => {
        const box = labelBox(placed, shown.stage, at, view, PICTURE);
        return box ? [{ text: placed.label.text, box }] : [];
    });

    if (words.length > RULES.labelsAtOnce) {
        watch.saw(
            `There are ${words.length} labels at once. At most ${RULES.labelsAtOnce}: take one out, or give an earlier one an "until"`
        );
    }

    for (const [index, { text, box }] of words.entries()) {
        for (const other of words.slice(index + 1)) {
            if (liesOver(box, other.box)) {
                watch.saw(
                    `The labels "${text}" and "${other.text}" lie over each other. Put them on different actors or spots`
                );
            }
        }
    }

    for (const { id, face, order } of seen) {
        if (!face) {
            continue;
        }

        const inPicture = shareOf(face, { left: 0, right: PICTURE.width, top: 0, bottom: PICTURE.height });

        if (inPicture > 0.04 && inPicture < 0.72) {
            watch.saw(
                `The face of "${id}" is cut by the edge of the picture. Choose another spot, a smaller size, or a camera that goes to him`,
                isLast ? 1 : STEP
            );
        }

        if (shareOf(face, CAPTIONS) > 0.12) {
            watch.saw(
                `The face of "${id}" is behind the captions. Choose a spot that is higher, or one below the captions`
            );
        }

        for (const { text, box } of words) {
            if (shareOf(face, box) > 0.16) {
                watch.saw(`The label "${text}" covers the face of "${id}". Put the label on another actor or a spot`);
            }
        }

        for (const other of seen) {
            if (
                other.order > order &&
                other.id !== id &&
                other.is !== "level" &&
                shareOf(face, smaller(other.body)) > 0.3
            ) {
                watch.saw(
                    `"${other.id}" stands in front of the face of "${id}". Give them different spots, or change their order`
                );
            }
        }
    }
}

/** The longest time in which nothing begins, moves or appears. */
function longestStill({ values, clock, outside, inside, entersAt }: Played): { from: number; to: number } {
    const busy: Array<readonly [number, number]> = [outside, inside].flatMap((shown) =>
        shown
            ? [
                  ...shown.stage.roles.flatMap(({ id }) =>
                      shown.stage
                          .actsOf(id)
                          .map(({ do: name, from, until }) => [from, name === "rain" ? clock.seconds : until] as const)
                  ),
                  ...shown.labels.map(({ from }) => [from, from + 0.5] as const),
              ]
            : []
    );

    if (values.camera.move !== "hold") {
        const { from, to } = movingFrom(values.camera, outside.stage);
        busy.push([from, to]);
    }

    if (inside) {
        busy.push([entersAt, entersAt + 1]);
    }

    if (values.board || values.weather !== "calm") {
        busy.push([0, clock.seconds]);
    }

    let [end, longest] = [0, { from: 0, to: 0 }];

    for (const [from, to] of [...busy.sort((a, b) => a[0] - b[0]), [clock.seconds, clock.seconds] as const]) {
        const start = Math.min(from, clock.seconds);

        if (start - end > longest.to - longest.from) {
            longest = { from: end, to: start };
        }

        end = Math.max(end, to);
    }

    return longest;
}

/** Every fault of a scene as a sentence that a writer can act on. */
export function viewerFaults(values: SceneValues, clock: Clock): string[] {
    const played = new Played(values, clock, PICTURE);
    const { outside, inside, entersAt } = played;
    const watch = new Watch();
    const everSeen = new Set<string>();

    for (let at = 0; at < clock.seconds; at += STEP) {
        const shown = inside && at >= entersAt ? inside : outside;
        // While it flies into something, nothing is where it belongs.
        const isFlying = inside !== null && at > entersAt - 0.8 && at < entersAt + 0.4;
        const seen = shown.stage.look(at, shown.viewAt(at), PICTURE);

        for (const { id, body } of seen) {
            if (
                shareOf(body, { left: 0, right: PICTURE.width, top: 0, bottom: PICTURE.height }) > 0.25 ||
                areaOf(body) > 2e6
            ) {
                everSeen.add(id);
            }
        }

        if (!isFlying) {
            lookAt(shown, at, seen, watch);
        }
    }

    const still = longestStill(played);
    const labels = [...outside.labels, ...(inside?.labels ?? [])];
    return [
        ...watch.longerThan(RULES.passSec),
        ...labels.flatMap(({ label, from, until }) => {
            const long = Math.min(until, clock.seconds) - from;
            return long < RULES.labelSec
                ? [
                      `The label "${label.text}" stands for ${Math.max(0, long).toFixed(1)} s and needs ${RULES.labelSec} s. Let it come earlier`,
                  ]
                : [];
        }),
        ...values.actors.flatMap(({ id, is, acts }) => [
            ...(is !== "ray" && !everSeen.has(id)
                ? [`"${id}" is never in the picture. Choose another spot or take him out`]
                : []),
            ...(is === "ray" && !acts.some((act) => act.do === "shine" && act.to)
                ? [`The ray "${id}" is not seen without the act "shine" with a "to"`]
                : []),
        ]),
        ...[outside, inside].flatMap((shown) =>
            (shown?.stage.roles ?? []).flatMap(({ id }) =>
                (shown?.stage.actsOf(id) ?? [])
                    .filter(({ from }) => from > clock.seconds - 0.25)
                    .map(
                        (act) =>
                            `The act "${act.do}" of "${id}" begins at ${act.from.toFixed(1)} s, and the shot ends at ${clock.seconds.toFixed(1)} s`
                    )
            )
        ),
        ...(still.to - still.from > RULES.stillSec
            ? [
                  `Nothing happens from ${still.from.toFixed(1)} to ${still.to.toFixed(1)} s. Let somebody do something, or move the camera`,
              ]
            : []),
    ];
}
