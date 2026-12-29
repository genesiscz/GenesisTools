import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { chance } from "../../paint/motion";
import { along, below, type CloudColors, ridge, type Stops, scattered } from "../brush";
import { birds, flower, grass, hut, leafy } from "../flora";
import { type Air, Place, type Spot, type Time } from "../place";
import { heaven, layer, starry, wandering } from "./heaven";

interface Light {
    sky: Stops;
    far: CloudColors;
    near: CloudColors;
    disc: { x: number; y: number; radius: number; color: string; around: string; reach: number };
    hills: readonly [string, string, string];
    edge: string;
    trees: readonly [string, string];
    windows: string;
    birds: string;
}

const LIGHT: Record<Time, Light> = {
    day: {
        sky: [
            [-900, "#0d5fd0"],
            [0, "#2a8ff0"],
            [700, "#6cc5fb"],
            [1250, "#c5ecfd"],
            [1560, "#fff3d6"],
        ],
        far: { light: "#f4fbff", middle: "#dceffb", shade: "#b4d9f3" },
        near: { light: "#ffffff", middle: "#eef8ff", shade: "#bcd9f2" },
        disc: { x: 850, y: 230, radius: 92, color: "#fff8dc", around: "#fff2b8", reach: 520 },
        hills: ["#9fd6a0", "#6cc26f", "#46a757"],
        edge: "#c4eb8a",
        trees: ["#2f8f4e", "#56b85c"],
        windows: "#7a5a4a",
        birds: "#2c5f94",
    },
    sunset: {
        sky: [
            [-900, "#1d1a5c"],
            [0, "#4a2f86"],
            [520, "#b04490"],
            [950, "#ff7a5e"],
            [1300, "#ffb45a"],
            [1560, "#ffe3a0"],
        ],
        far: { light: "#ffb58a", middle: "#f58a80", shade: "#b85c94" },
        near: { light: "#ffd9ac", middle: "#ff9c86", shade: "#a04f92" },
        disc: { x: 730, y: 1150, radius: 130, color: "#fff2ba", around: "#ffd070", reach: 820 },
        hills: ["#b8587f", "#7d3d77", "#4b2a63"],
        edge: "#ff9f6b",
        trees: ["#3a2058", "#6a3570"],
        windows: "#ffd86b",
        birds: "#5a2a66",
    },
    night: {
        sky: [
            [-900, "#040720"],
            [0, "#0b1140"],
            [800, "#1b2a6e"],
            [1560, "#4a62ad"],
        ],
        far: { light: "#4a5da4", middle: "#3a4b8f", shade: "#26346f" },
        near: { light: "#6a7ec4", middle: "#4b5ea6", shade: "#2a397a" },
        disc: { x: 830, y: 300, radius: 88, color: "#fff4cf", around: "#a9baff", reach: 430 },
        hills: ["#2c3f80", "#1d2c64", "#121d49"],
        edge: "#5a74c4",
        trees: ["#0e1840", "#1f2f6b"],
        windows: "#ffd86b",
        birds: "#0b1440",
    },
};

const HORIZON = 1590;
const farHill = ridge(3, { high: 46, wide: 300 });
const midHill = ridge(8, { high: 58, wide: 380 });
const nearHill = ridge(1, { high: 40, wide: 460 });

function farHills(context: SKRSContext2D, { box, time }: Air): void {
    const { hills, trees } = LIGHT[time];
    below(context, box, (x) => HORIZON - 20 + farHill(x), hills[0]);
    context.fillStyle = blend(hills[0], trees[0], 0.4);
    context.beginPath();
    scattered(box, { gap: 34, seed: 6 }, (x, _index, luck) => {
        if (luck > 0.35) {
            const foot = HORIZON - 16 + farHill(x);
            const high = 22 + 20 * luck;
            context.moveTo(x, foot - high);
            context.lineTo(x + high * 0.36, foot);
            context.lineTo(x - high * 0.36, foot);
        }
    });
    context.fill();
}

function village(context: SKRSContext2D, { box, time, at }: Air): void {
    const { hills, trees, windows, edge } = LIGHT[time];
    const line = (x: number) => HORIZON + 80 + midHill(x);
    below(context, box, line, hills[1]);
    along(context, box, (x) => line(x) + 5, { color: `${edge}90`, wide: 9 });
    const walls = time === "night" ? "#31407f" : time === "sunset" ? "#9a5580" : "#fff0d4";
    const roof = time === "night" ? "#1a2558" : time === "sunset" ? "#5d2f66" : "#e8604a";
    scattered(box, { gap: 96, seed: 12, room: 120 }, (x, index, luck) => {
        const foot = line(x) + 16;

        if (luck > 0.62) {
            hut(context, x, foot, 62 + 26 * luck, { wall: walls, roof, window: windows });
        } else if (luck > 0.12) {
            leafy(context, x, foot, 92 + 64 * chance(index + 3), trees);
        }
    });

    if (time !== "night") {
        birds(context, 200 + ((at * 34) % 1300) - 100, 1180, at, LIGHT[time].birds);
    }
}

function meadow(context: SKRSContext2D, { box, time, at }: Air): void {
    const { hills, edge, trees } = LIGHT[time];
    const line = (x: number) => HORIZON + 170 + nearHill(x);
    below(context, box, line, hills[2]);
    along(context, box, (x) => line(x) + 6, { color: edge, wide: 10 });
    context.beginPath();
    scattered(box, { gap: 58, seed: 17 }, (x, index, luck) => {
        const foot = line(x) + 200 * chance(index + 6) ** 2;
        grass(context, x, foot + 6, 24 + 20 * luck, 0.18 * Math.sin(at * 1.6 + index));
    });
    context.fillStyle = blend(hills[2], trees[1], 0.6);
    context.fill();
    scattered(box, { gap: 190, seed: 23 }, (x, index, luck) => {
        const color =
            time === "day"
                ? ["#ff7f9f", "#ffffff", "#ffd45c"][((index % 3) + 3) % 3]
                : blend("#ff9fbf", hills[2], 0.55);
        flower(context, x, line(x) + 60 + 120 * luck, 25 + 8 * luck, color ?? "#ffffff");
    });
}

const far = { colors: (time: Time) => LIGHT[time].far, wide: [240, 430], gap: 330, speed: 7 } as const;
const near = { colors: (time: Time) => LIGHT[time].near, wide: [340, 620], gap: 760, speed: 14 } as const;

/** A wide sky over a village, with clouds in several depths. */
export class Sky extends Place {
    readonly id = "sky";
    readonly about =
        "A wide sky with heap clouds in several depths, and hills with a village far below. At sunset it is orange and violet, at night full of stars.";
    readonly reach = { top: 100, bottom: 960 };
    override readonly rainsTo = HORIZON + 60;
    readonly spots: Record<string, Spot> = {
        "high-left": { x: 260, y: 330, says: "high in the sky, left" },
        high: { x: 540, y: 310, says: "high in the sky" },
        "high-right": { x: 810, y: 330, says: "high in the sky, right" },
        left: { x: 250, y: 660, says: "in the middle of the sky, left" },
        middle: { x: 540, y: 660, says: "in the middle of the sky" },
        right: { x: 830, y: 660, says: "in the middle of the sky, right" },
        "low-left": { x: 260, y: 1000, says: "low in the sky, left" },
        low: { x: 540, y: 1010, says: "low in the sky, just above the captions" },
        "low-right": { x: 820, y: 1000, says: "low in the sky, right" },
        "far-away": { x: 330, y: 1120, scale: 0.3, depth: 0.4, says: "far away over the hills" },
        "hill-left": {
            x: 230,
            y: 1890,
            stands: true,
            says: "on the meadow, left (below the captions; a person who looks up)",
        },
        hill: { x: 540, y: 1895, stands: true, says: "on the meadow" },
        "hill-right": { x: 850, y: 1890, stands: true, says: "on the meadow, right" },
    };
    readonly back = [
        heaven((time) => LIGHT[time]),
        starry(130, 1300),
        wandering(0.22, { ...far, from: 1010, to: 1110, seed: 2 }),
        wandering(0.22, { ...far, from: 1280, to: 1380, speed: 5, seed: 11 }),
        wandering(0.45, { ...near, from: 190, to: 290, seed: 31 }),
        wandering(0.45, { ...near, from: 800, to: 910, speed: 18, seed: 40 }),
        layer(0.35, farHills),
        layer(0.6, village),
        layer(1, meadow),
    ];
}
