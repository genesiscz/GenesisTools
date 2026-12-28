import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { chance } from "../../paint/motion";
import { along, below, type CloudColors, circles, ridge, type Stops, scattered } from "../brush";
import { flower, grass, leafy } from "../flora";
import { type Air, Place, type Spot, type Time } from "../place";
import { type Heaven, heaven, layer, starry, wandering } from "./heaven";

const GRASS = 470;

interface Light {
    sky: Stops;
    clouds: CloudColors;
    disc: string;
    hill: string;
    grass: readonly [string, string];
    trees: readonly [string, string];
}

const LIGHT: Record<Time, Light> = {
    day: {
        sky: [
            [-700, "#2a8ff0"],
            [100, "#6cc5fb"],
            [470, "#fff0cf"],
        ],
        clouds: { light: "#ffffff", middle: "#eef8ff", shade: "#c0dcf2" },
        disc: "#fff8dc",
        hill: "#8fd08c",
        grass: ["#5fbf58", "#a5e06a"],
        trees: ["#2f8f4e", "#56b85c"],
    },
    sunset: {
        sky: [
            [-700, "#4a2f86"],
            [100, "#e0607f"],
            [470, "#ffd28a"],
        ],
        clouds: { light: "#ffd9ac", middle: "#ff9f86", shade: "#b05a92" },
        disc: "#fff2ba",
        hill: "#a0588f",
        grass: ["#6a5a7a", "#e09a7a"],
        trees: ["#3a2058", "#6a3570"],
    },
    night: {
        sky: [
            [-700, "#070b2a"],
            [470, "#3b5aa6"],
        ],
        clouds: { light: "#6a7ec4", middle: "#4b5ea6", shade: "#2a397a" },
        disc: "#fff4cf",
        hill: "#22356f",
        grass: ["#1f4a5c", "#3f7f7a"],
        trees: ["#0e1840", "#1f2f6b"],
    },
};

/** From the grass down: the height of the upper edge, the color of the layer and the color of its light edge. */
const LAYERS = [
    { top: GRASS + 26, color: "#6f4630", edge: "#8f6040", line: ridge(3, { high: 10, wide: 160 }) },
    { top: 760, color: "#b56a3a", edge: "#d98c4c", line: ridge(5, { high: 24, wide: 210 }) },
    { top: 1010, color: "#d99a52", edge: "#f2bd6f", line: ridge(8, { high: 28, wide: 260 }) },
    { top: 1240, color: "#7a7390", edge: "#a29bbb", line: ridge(2, { high: 30, wide: 230 }) },
    { top: 1560, color: "#4d4770", edge: "#6d6694", line: ridge(6, { high: 34, wide: 280 }) },
    { top: 1960, color: "#352c57", edge: "#ff8a4a", line: ridge(9, { high: 26, wide: 250 }) },
] as const;

const heavenOf = (time: Time): Heaven => {
    const { sky, disc } = LIGHT[time];
    return { sky, disc: { x: 850, y: 170, radius: 66, color: disc, around: disc, reach: 330 } };
};

const hill = ridge(7, { high: 34, wide: 260 });

function hills(context: SKRSContext2D, { box, time }: Air): void {
    const { hill: color, trees } = LIGHT[time];
    below(context, { ...box, bottom: GRASS + 80 }, (x) => 400 + hill(x), color);
    scattered(box, { gap: 230, seed: 5, room: 200 }, (x, index, luck) => {
        leafy(context, x, 440 + hill(x) * 0.6, 110 + 90 * luck, [trees[0], blend(trees[1], color, 0.2 * (index & 1))]);
    });
}

/** Stones of a layer: flat ovals with a light upper half. */
function stones(
    context: SKRSContext2D,
    box: Air["box"],
    {
        from,
        to,
        gap,
        size,
        colors,
        seed,
    }: { from: number; to: number; gap: number; size: number; colors: readonly [string, string]; seed: number }
): void {
    for (const [color, share] of [
        [colors[0], 1],
        [colors[1], 0.66],
    ] as const) {
        context.beginPath();
        scattered(box, { gap, seed, room: size * 2 }, (x, index, luck) => {
            const y = from + (to - from) * chance(index * 2 + seed);
            const own = size * (0.5 + 0.8 * luck);
            const lift = share < 1 ? own * 0.14 : 0;
            context.moveTo(x + own * share, y - lift);
            context.ellipse(x, y - lift, own * share, own * 0.62 * share, 0.4 * (luck - 0.5), 0, 7);
        });
        context.fillStyle = color;
        context.fill();
    }
}

function roots(context: SKRSContext2D, { box }: Air): void {
    context.strokeStyle = "#a9785a";
    context.lineCap = "round";
    context.lineWidth = 9;
    context.beginPath();
    scattered(box, { gap: 230, seed: 5, room: 200 }, (x, index) => {
        for (const side of [-1, 0, 1]) {
            const long = 90 + 90 * chance(index + side + 9);
            const [tipX, tipY] = [x + side * 70 + 20 * Math.sin(index), GRASS + 30 + long];
            context.moveTo(x + side * 12, GRASS + 20);
            context.bezierCurveTo(x + side * 20, GRASS + 60, tipX - side * 30, tipY - 50, tipX, tipY);
            context.moveTo(x + side * 38, GRASS + 30 + long * 0.5);
            context.lineTo(x + side * 38 + (side || 1) * 40, GRASS + 30 + long * 0.72);
        }
    });
    context.stroke();
}

/** Water that fills the gaps between the stones of one layer. */
function water(context: SKRSContext2D, { box, at }: Air): void {
    const layer = LAYERS[3];
    const top = (x: number) => layer.top + layer.line(x);
    context.save();
    context.beginPath();
    context.rect(box.left, 1240, box.right - box.left, 330);
    context.clip();
    context.fillStyle = "#3fa9e8";
    context.beginPath();
    scattered(box, { gap: 150, seed: 71, room: 160 }, (x, index, luck) => {
        const y = 1330 + 190 * chance(index + 3);
        const [wide, high] = [66 + 50 * luck, 26 + 20 * luck];
        context.moveTo(x + wide, y);
        context.bezierCurveTo(x + wide, y - high * 1.2, x - wide * 0.8, y - high * 1.3, x - wide, y);
        context.bezierCurveTo(x - wide * 1.1, y + high * 1.2, x + wide * 0.9, y + high, x + wide, y);
    });
    context.fill();
    context.fillStyle = "#a8e4ff";
    context.beginPath();
    scattered(box, { gap: 150, seed: 71, room: 160 }, (x, index, luck) => {
        const y = 1330 + 190 * chance(index + 3) - 9;
        const wide = (34 + 24 * luck) * (0.8 + 0.2 * Math.sin(at * 2 + index));
        context.moveTo(x + wide, y);
        context.ellipse(x, y, wide, 5, 0, 0, 7);
    });
    context.fill();
    context.restore();
    along(context, box, top, { color: layer.edge, wide: 12 });
}

function shell(context: SKRSContext2D, x: number, y: number, size: number, color: string): void {
    context.strokeStyle = color;
    context.lineWidth = size * 0.2;
    context.beginPath();

    for (let step = 0; step < 60; step++) {
        const turn = step * 0.24;
        const far = size * (0.08 + 0.065 * turn);
        context.lineTo(x + Math.cos(turn) * far, y + Math.sin(turn) * far);
    }

    context.stroke();
}

function bone(context: SKRSContext2D, x: number, y: number, long: number, turn: number): void {
    context.save();
    context.translate(x, y);
    context.rotate(turn);
    circles(context, [
        [-long, -11, 15],
        [-long, 11, 15],
        [long, -11, 15],
        [long, 11, 15],
    ]);
    context.rect(-long, -10, long * 2, 20);
    context.fillStyle = "#f0e4cf";
    context.fill();
    context.restore();
}

function ground(context: SKRSContext2D, air: Air): void {
    const { box, at } = air;

    for (const [index, { top, color, edge, line }] of LAYERS.entries()) {
        if (top - 60 < box.bottom) {
            // Only down to the next layer, because that one covers the rest.
            const foot = Math.min(box.bottom, (LAYERS[index + 1]?.top ?? box.bottom) + 60);
            below(context, { ...box, bottom: foot }, (x) => top + line(x), color);
            along(context, box, (x) => top + line(x) + 5, { color: edge, wide: 11 });
        }
    }

    roots(context, air);
    stones(context, box, { from: 600, to: 730, gap: 120, size: 22, colors: ["#523322", "#8a6248"], seed: 11 });
    stones(context, box, { from: 830, to: 970, gap: 96, size: 26, colors: ["#94532c", "#cf8a55"], seed: 17 });
    stones(context, box, { from: 1080, to: 1210, gap: 44, size: 13, colors: ["#b87c3e", "#f0c480"], seed: 23 });
    stones(context, box, { from: 1300, to: 1530, gap: 58, size: 34, colors: ["#625b7a", "#958eae"], seed: 29 });
    water(context, air);

    // Cracks and old bones in the hard stone, and what glows under it.
    context.strokeStyle = "#3a345a";
    context.lineWidth = 7;
    context.beginPath();
    scattered(box, { gap: 260, seed: 41, room: 200 }, (x, index) => {
        const y = 1650 + 160 * chance(index);
        context.moveTo(x, y);
        context.lineTo(x + 50, y + 46);
        context.lineTo(x + 34, y + 96);
        context.lineTo(x + 92, y + 150);
        context.moveTo(x + 50, y + 46);
        context.lineTo(x + 104, y + 52);
    });
    context.stroke();
    scattered(box, { gap: 420, seed: 47, room: 200 }, (x, index, luck) => {
        const y = 1680 + 150 * luck;

        if (index % 2 === 0) {
            shell(context, x, y, 62, "#d9cfe8");
        } else {
            bone(context, x, y, 62, 0.4 - luck);
        }
    });

    if (box.bottom > 1920) {
        for (const [index, color] of ["#8a2f4a", "#d9502f", "#ff9a3d"].entries()) {
            const y = 2040 + index * 62;
            below(
                context,
                box,
                (x) => y + 16 * Math.sin(x / (120 - index * 18) + at * (0.9 + index * 0.3)) + 9 * Math.sin(x / 43 - at),
                color
            );
        }
    }
}

function surface(context: SKRSContext2D, { box, time, at }: Air): void {
    const { grass: greens } = LIGHT[time];
    const line = (x: number) => GRASS + 10 * Math.sin(x / 120);
    context.beginPath();
    scattered(box, { gap: 34, seed: 61 }, (x, index, luck) =>
        grass(context, x, line(x) + 8, 26 + 18 * luck, 0.16 * Math.sin(at * 1.7 + index))
    );
    context.fillStyle = blend(greens[0], greens[1], 0.35);
    context.fill();
    along(context, box, (x) => line(x) + 20, { color: greens[0], wide: 42 });
    along(context, box, (x) => line(x) + 5, { color: greens[1], wide: 12 });
    scattered(box, { gap: 240, seed: 67 }, (x, index) =>
        flower(context, x, line(x) + 4, 24, ["#ff7f9f", "#ffffff", "#ffd45c"][((index % 3) + 3) % 3] ?? "")
    );
}

/** A worm looks out of the soil now and then. */
function worm(context: SKRSContext2D, { at }: Air): void {
    const out = Math.max(0, Math.sin(at * 0.9)) * 60;
    context.strokeStyle = "#f59aa4";
    context.lineCap = "round";
    context.lineWidth = 26;
    context.beginPath();
    context.moveTo(930, 668);
    context.quadraticCurveTo(930 - out * 0.7, 640 + 10 * Math.sin(at * 4), 930 - out * 1.5, 660);
    context.stroke();
    context.fillStyle = "#16161d";
    context.beginPath();
    context.arc(930 - out * 1.5 - 4, 654, 4.5, 0, 7);
    context.fill();
    context.fillStyle = "#523322";
    context.beginPath();
    context.ellipse(946, 668, 24, 20, 0, 0, 7);
    context.fill();
}

/** The ground cut open, from the grass down to hot stone. */
export class Underground extends Place {
    readonly id = "underground";
    readonly about =
        "The ground cut open: grass with trees on top, then dark soil with roots, clay, sand, stones with water between them, hard rock with old shells and bones, and heat far below.";
    readonly reach = { top: 640, bottom: 1300 };
    override readonly rainsTo = GRASS;
    readonly spots: Record<string, Spot> = {
        "sky-left": { x: 250, y: 230, says: "in the sky, left" },
        "sky-right": { x: 830, y: 220, says: "in the sky, right" },
        "grass-left": { x: 230, y: 478, stands: true, says: "on the grass, left" },
        grass: { x: 540, y: 478, stands: true, says: "on the grass" },
        "grass-right": { x: 850, y: 478, stands: true, says: "on the grass, right" },
        soil: { x: 540, y: 640, says: "in the dark soil" },
        clay: { x: 540, y: 900, says: "in the clay" },
        "clay-left": { x: 260, y: 900, says: "in the clay, left" },
        "clay-right": { x: 820, y: 900, says: "in the clay, right" },
        sand: { x: 540, y: 1090, says: "in the sand" },
        "ground-water": {
            x: 540,
            y: 1420,
            says: "in the ground water (behind the captions; good with the camera dive)",
        },
        "hard-rock": { x: 540, y: 1760, says: "in the hard rock, deep down" },
    };
    readonly back = [
        heaven(heavenOf),
        starry(60, 420),
        wandering(0.1, {
            colors: (time) => LIGHT[time].clouds,
            from: 150,
            to: 300,
            wide: [220, 400],
            gap: 460,
            speed: 8,
            seed: 3,
        }),
        layer(0.7, hills),
        layer(1, ground),
        layer(1, worm),
        layer(1, surface),
    ];
}
