import type { SKRSContext2D } from "@napi-rs/canvas";
import { chance } from "../../paint/motion";
import { type Box, sprite } from "../brush";
import { Place, type Spot, type Time } from "../place";

/** The insides of things, seen from very near: everything floats, and nothing has a ground. */

const SPOTS: Record<string, Spot> = {
    "in-left": { x: 250, y: 660, says: "inside, left" },
    "in-middle": { x: 540, y: 640, says: "inside, in the middle" },
    "in-right": { x: 830, y: 660, says: "inside, right" },
    "in-top-left": { x: 260, y: 330, says: "inside, at the top left" },
    "in-top": { x: 540, y: 310, says: "inside, at the top" },
    "in-top-right": { x: 820, y: 330, says: "inside, at the top right" },
    "in-low-left": { x: 260, y: 1000, says: "inside, low, left" },
    "in-low": { x: 540, y: 1010, says: "inside, low, above the captions" },
    "in-low-right": { x: 820, y: 1000, says: "inside, low, right" },
    "in-far": { x: 700, y: 480, scale: 0.4, depth: 0.5, says: "inside, far behind" },
    "in-foot": { x: 540, y: 1700, says: "inside, below the captions" },
};

/** Things that float around, each one on its own small way. Those that leave on one side come back on the other. */
export function floating(
    box: Box,
    at: number,
    { count, seed, speed }: { count: number; seed: number; speed: number },
    paint: (x: number, y: number, luck: number, index: number) => void
): void {
    const [wide, tall] = [box.right - box.left + 300, box.bottom - box.top + 300];

    for (let index = 0; index < count; index++) {
        const [a, b, luck] = [chance(index + seed), chance(index + seed + 100), chance(index + seed + 200)];
        const x = box.left - 150 + ((a * wide + at * speed * (luck - 0.35) + wide * 4) % wide);
        const y = box.top - 150 + ((b * tall - at * speed * 0.5 * (0.4 + luck) + tall * 8) % tall);
        paint(x + 14 * Math.sin(at + index), y + 12 * Math.cos(at * 0.8 + index), luck, index);
    }
}

/** A soft round spot, as a light that is out of focus. */
export function soft(context: SKRSContext2D, x: number, y: number, radius: number, color: string): void {
    const picture = sprite(`soft/${color}`, { width: 160, height: 160 }, (inner) => {
        const light = inner.createRadialGradient(80, 80, 40, 80, 80, 80);
        light.addColorStop(0, color);
        light.addColorStop(1, `${color}00`);
        inner.fillStyle = light;
        inner.fillRect(0, 0, 160, 160);
    });
    context.drawImage(picture, x - radius, y - radius, radius * 2, radius * 2);
}

export abstract class Inner extends Place {
    readonly reach = { top: 860, bottom: 1060 };
    readonly spots = SPOTS;
    override readonly times: readonly Time[] = ["day"];
}
