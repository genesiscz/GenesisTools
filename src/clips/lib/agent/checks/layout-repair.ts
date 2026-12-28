import { type Box, factsOf } from "../../facts";
import { overlap } from "../../place-text";
import type { View } from "../views";
import type { Evidence } from "./evidence";
import type { Repair } from "./finding";

const MOVING = "breathing-layout";
const STACKED = "face-over-game";
const PARTS: Readonly<Record<string, "camera" | "game">> = { Face: "camera", Game: "game" };
/** A little more than was measured, because the line between two windows is soft. */
const SPARE = 0.006;

const has = ({ proposals }: Evidence, effect: string) =>
    proposals.some((item) => item.state === "accepted" && item.effect === effect);

/** A layout that moves shows its parts in two sizes. The steady one was made to keep bars out and lines whole. */
export function steadyRepair(evidence: Evidence): Repair | undefined {
    return has(evidence, MOVING)
        ? {
              say: "takes the steady layout, which keeps bars out and lines of the game whole",
              look: { layout: "steady" },
          }
        : undefined;
}

/** The crop without its outer `share` on one side: moved over when there is room, else narrower around its middle. */
export function cropWithout(crop: Box, side: "left" | "right", share: number, taken: readonly Box[]): Box {
    const cut = crop.width * share + SPARE;
    const moved = { ...crop, x: side === "left" ? crop.x + cut : crop.x - cut };
    const fits = moved.x >= 0 && moved.x + moved.width <= 1 && !taken.some((box) => overlap(box, moved));

    if (fits) {
        return moved;
    }

    const width = crop.width - cut;
    const height = (crop.height * width) / crop.width;
    return { x: side === "left" ? crop.x + cut : crop.x, y: crop.y + (crop.height - height) / 2, width, height };
}

/**
 * Takes a strip at the side of one part of the layout out of its crop, only in the seconds where it shows: everywhere
 * else the crop is right, and a move there would cut a word of the game off.
 */
export function stripRepair(
    evidence: Evidence,
    { view, side, share, from, to }: { view: View; side: "left" | "right"; share: number; from: number; to: number }
): Repair | undefined {
    const part = PARTS[view.name];

    if (!part || !has(evidence, STACKED)) {
        return steadyRepair(evidence);
    }

    const webcams =
        view.name === "Game" && evidence.facts ? factsOf(evidence.facts, "webcam-box").map((fact) => fact.box) : [];
    const crop = cropWithout(view.shows, side, share, webcams);
    return {
        say: `moves the ${view.name.toLowerCase()} off the strip from ${from.toFixed(1)} to ${to.toFixed(1)} s`,
        parts: { from, to, boxes: { [part]: crop } },
    };
}
