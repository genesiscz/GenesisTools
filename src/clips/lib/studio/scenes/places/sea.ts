import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { chance } from "../../paint/motion";
import { along, below, type CloudColors, colorAt, ridge, type Stops, scattered, wash } from "../brush";
import { type Air, Place, type Spot, type Time } from "../place";
import { type Heaven, heaven, layer, starry, wandering } from "./heaven";
import { coral, plant } from "./reef";

const HORIZON = 560;
const SURFACE = 700;
const BED = 1690;

interface Light {
    sky: Stops;
    clouds: CloudColors;
    /** The sun or the moon, and the light around it. */
    disc: string;
    around: string;
    far: Stops;
    water: Stops;
    foam: string;
    bed: readonly [string, string, string];
    plants: readonly [string, string];
    corals: readonly string[];
}

const LIGHT: Record<Time, Light> = {
    day: {
        sky: [
            [-500, "#1f7fe0"],
            [100, "#43aef5"],
            [420, "#a6defb"],
            [560, "#fff0cf"],
        ],
        clouds: { light: "#ffffff", middle: "#eef7ff", shade: "#c3def4" },
        disc: "#fff6d6",
        around: "#fff2c0",
        far: [
            [560, "#7fd4ef"],
            [620, "#3fb9e6"],
            [720, "#1e9ddb"],
        ],
        water: [
            [690, "#2bc3e2"],
            [740, "#28bfe1"],
            [860, "#1597d3"],
            [1200, "#0d63b0"],
            [1700, "#0a3f86"],
            [2300, "#07265c"],
        ],
        foam: "#ffffff",
        bed: ["#1b5c9c", "#e3b877", "#f3d092"],
        plants: ["#12806f", "#1fa883"],
        corals: ["#ff6f7d", "#ff9d4d", "#ffd05c", "#c86bd8"],
    },
    sunset: {
        sky: [
            [-500, "#2c2470"],
            [40, "#7a3a93"],
            [300, "#e0567f"],
            [470, "#ff9058"],
            [560, "#ffd98a"],
        ],
        clouds: { light: "#ffd7a8", middle: "#ff9f86", shade: "#b85a92" },
        disc: "#fff0b0",
        around: "#ffc266",
        far: [
            [560, "#ffb76c"],
            [620, "#d9698a"],
            [720, "#7d4b9c"],
        ],
        water: [
            [690, "#a45aa4"],
            [860, "#5e3f97"],
            [1200, "#362a77"],
            [1700, "#1f1a55"],
            [2300, "#120e38"],
        ],
        foam: "#ffe3c4",
        bed: ["#2c2468", "#a0668a", "#c98a93"],
        plants: ["#2a4a72", "#3a6b80"],
        corals: ["#ff6f7d", "#ff9d4d", "#e2589a", "#a45ad0"],
    },
    night: {
        sky: [
            [-500, "#070b2a"],
            [200, "#141d57"],
            [560, "#3b5aa6"],
        ],
        clouds: { light: "#6f86c9", middle: "#4d64a8", shade: "#2c3c7c" },
        disc: "#fff4cf",
        around: "#b9c8ff",
        far: [
            [560, "#33529c"],
            [720, "#1a2f6d"],
        ],
        water: [
            [690, "#1f4486"],
            [860, "#15326c"],
            [1200, "#0e2152"],
            [1700, "#09163a"],
            [2300, "#050c22"],
        ],
        foam: "#bcd0ff",
        bed: ["#0f2557", "#3f4f86", "#5a6aa0"],
        plants: ["#123a5a", "#1a5570"],
        corals: ["#b45a8a", "#b0704f", "#5fe0c8", "#7a5ac0"],
    },
};

const swell = (x: number, at: number) =>
    15 * Math.sin(x / 150 + at * 1.5) + 8 * Math.sin(x / 67 - at * 2.1) + 5 * Math.sin(x / 31 + at * 2.9);

const heavenOf = (time: Time): Heaven => {
    const { sky, disc, around } = LIGHT[time];
    const [x, y] = time === "sunset" ? [690, 520] : [800, 250];
    return {
        sky,
        disc: { x, y, radius: time === "night" ? 62 : 84, color: disc, around, reach: time === "sunset" ? 620 : 400 },
    };
};

/** The open water up to the horizon, seen from a little above, with the way of the light on it. */
function farWater(context: SKRSContext2D, { box, size, time, at, row }: Air): void {
    const light = LIGHT[time];
    wash(context, box, light.far, { ...size, from: row(HORIZON, 0.3), to: row(SURFACE + 10, 0.92) });
    const middle = time === "sunset" ? 690 : 800;
    context.lineCap = "round";

    for (let glint = 0; glint < 46; glint++) {
        const near = chance(glint * 1.3);
        const y = HORIZON + 8 + near * 130;
        const isLight = glint % 3 !== 0;
        const x = isLight
            ? middle + (chance(glint + 5) - 0.5) * (120 + near * 260)
            : box.left + chance(glint + 9) * (box.right - box.left);
        const long = (14 + 60 * near) * (0.7 + 0.3 * Math.sin(at * 2.2 + glint));
        context.strokeStyle = isLight ? light.around : light.foam;
        context.globalAlpha = (isLight ? 0.75 : 0.3) * (0.55 + 0.45 * Math.sin(at * 1.7 + glint * 2.4));
        context.lineWidth = 3 + 5 * near;
        context.beginPath();
        context.moveTo(x - long, y);
        context.lineTo(x + long, y);
        context.stroke();
    }

    context.globalAlpha = 1;
}

/** The far wall of the cut: a darker wave, so that an actor on the water is between two of them. */
function farEdge(context: SKRSContext2D, { box, time, at }: Air): void {
    const { water } = LIGHT[time];
    below(
        context,
        { ...box, bottom: SURFACE + 220 },
        (x) => SURFACE - 26 + 0.8 * swell(x + 300, at * 0.8),
        colorAt(water, 800)
    );
}

function water(context: SKRSContext2D, { box, size, time, at, row }: Air): void {
    const { water: stops, foam } = LIGHT[time];
    const line = (x: number) => SURFACE + swell(x, at);
    const flat = SURFACE + 34;
    // Only the edge is a wave. The deep water under it is a plain wash, which costs a quarter of a gradient.
    below(context, { ...box, bottom: Math.min(box.bottom, flat + 6) }, line, colorAt(stops, SURFACE), 16);
    wash(context, box, stops, { ...size, from: row(flat, 1) });
    // The skin of the water: light on its edge, and a pale band under it.
    along(context, box, (x) => line(x) + 20, { color: `${foam}30`, wide: 34, step: 16 });
    along(context, box, line, { color: foam, wide: 9, step: 16 });
}

/** Light that falls into the water and moves with the waves. */
function beams(context: SKRSContext2D, { box, time, at }: Air): void {
    const { foam } = LIGHT[time];
    const down = context.createLinearGradient(0, SURFACE, 0, 1560);
    down.addColorStop(0, `${foam}${time === "night" ? "16" : "30"}`);
    down.addColorStop(1, `${foam}00`);
    context.fillStyle = down;
    context.beginPath();
    scattered(box, { gap: 330, seed: 21, room: 700 }, (x, index, luck) => {
        const sway = 34 * Math.sin(at * 0.55 + index);
        const wide = 46 + 80 * luck;
        const [near, far] = [x + sway, x + sway + wide];
        context.moveTo(near, SURFACE + 6 + swell(near * 1.25, at));
        context.lineTo(far, SURFACE + 6 + swell(far * 1.25, at));
        context.lineTo(x + sway * 1.6 + wide * 2.2 - 330, 1560);
        context.lineTo(x + sway * 1.6 - 330 - wide * 0.4, 1560);
        context.closePath();
    });
    context.fill();
}

function fish(context: SKRSContext2D, { box, time, at }: Air): void {
    const body = blend(LIGHT[time].water[2]?.[1] ?? "#0d63b0", "#041a3c", 0.42);
    context.fillStyle = body;
    context.beginPath();

    for (let one = 0; one < 11; one++) {
        const way = 1700;
        const start = chance(one) * 420 + 260 * Math.floor(one / 6);
        const x = box.left - 200 + ((start + at * 46) % way);
        const y = 1010 + 130 * chance(one + 30) + 10 * Math.sin(at * 2 + one);
        const size = 13 + 8 * chance(one + 60);
        const wag = Math.sin(at * 9 + one * 2) * size * 0.35;
        context.moveTo(x + size * 1.7, y);
        context.quadraticCurveTo(x, y - size, x - size * 1.5, y);
        context.quadraticCurveTo(x, y + size, x + size * 1.7, y);
        context.moveTo(x - size * 1.2, y);
        context.lineTo(x - size * 2.3, y - size * 0.75 + wag);
        context.lineTo(x - size * 2.3, y + size * 0.75 + wag);
        context.closePath();
    }

    context.fill();
}

const farBed = ridge(2, { high: 60, wide: 260 });
const bed = ridge(5, { high: 34, wide: 330 });

function farGround(context: SKRSContext2D, { box, time }: Air): void {
    below(context, box, (x) => 1530 + farBed(x), LIGHT[time].bed[0]);
    context.fillStyle = blend(LIGHT[time].bed[0], "#000000", 0.16);
    scattered(box, { gap: 420, seed: 3, room: 300 }, (x, index, luck) => {
        const [wide, high] = [120 + 120 * luck, 130 + 150 * chance(index + 4)];
        const foot = 1580 + farBed(x);
        context.beginPath();
        context.moveTo(x - wide, foot + 700);
        context.lineTo(x - wide, foot + 60);
        context.bezierCurveTo(x - wide, foot - high * 0.7, x - wide * 0.3, foot - high, x, foot - high);
        context.bezierCurveTo(x + wide * 0.6, foot - high, x + wide * 0.8, foot - high * 0.3, x + wide, foot + 60);
        context.lineTo(x + wide, foot + 700);
        context.fill();
    });
}

function ground(context: SKRSContext2D, { box, time, at }: Air): void {
    const { bed: sand, plants, corals } = LIGHT[time];
    scattered(box, { gap: 210, seed: 9, room: 160 }, (x, index, luck) => {
        plant(context, {
            x,
            foot: BED + bed(x) + 40,
            high: 150 + 210 * luck,
            color: plants[index & 1] ?? "",
            at,
            seed: index,
        });
    });
    below(context, box, (x) => BED + bed(x), sand[1]);
    below(context, box, (x) => BED + 74 + 0.8 * bed(x * 0.8 + 400), sand[2]);
    scattered(box, { gap: 250, seed: 14, room: 160 }, (x, index, luck) => {
        coral(context, {
            x,
            foot: BED + 60 + bed(x) * 0.8 + 70 * chance(index + 2),
            size: 80 + 80 * luck,
            color: corals[((index % 4) + 4) % 4] ?? "",
            kind: ((index % 3) + 3) % 3,
        });
    });
    context.fillStyle = blend(sand[1], "#000000", 0.12);
    context.beginPath();
    scattered(box, { gap: 74, seed: 31 }, (x, index) => {
        const y = BED + 110 + 130 * chance(index + 8);
        context.moveTo(x + 9, y);
        context.ellipse(x, y, 9 + 8 * chance(index), 5, 0, 0, 7);
    });
    context.fill();
}

function bubbles(context: SKRSContext2D, { box, time, at }: Air): void {
    context.strokeStyle = `${LIGHT[time].foam}90`;
    context.lineWidth = 4;
    context.beginPath();

    for (let one = 0; one < 16; one++) {
        const way = 900;
        const up = (chance(one) * way + at * (60 + 50 * chance(one + 20))) % way;
        const x = box.left + chance(one + 40) * (box.right - box.left) + 14 * Math.sin(at * 2 + one);
        const radius = 5 + 11 * chance(one + 60);
        context.moveTo(x + radius, 1650 - up);
        context.arc(x, 1650 - up, radius, 0, 7);
    }

    context.stroke();
}

/** The open sea, cut open in front, so that one sees above and below the water at once. */
export class Sea extends Place {
    readonly id = "sea";
    readonly about =
        "The open sea, cut open at the front: sky, the surface with waves, and the water below it down to corals on the ground.";
    readonly reach = { top: 420, bottom: 1130 };
    override readonly rainsTo = SURFACE;
    readonly spots: Record<string, Spot> = {
        "sky-left": { x: 270, y: 330, says: "in the sky, left" },
        sky: { x: 540, y: 330, says: "in the sky" },
        "sky-right": { x: 800, y: 320, says: "in the sky, right, where the sun stands" },
        "far-away": { x: 300, y: 545, scale: 0.3, depth: 0.3, says: "far away at the horizon" },
        "water-left": { x: 250, y: 680, floats: true, behind: true, says: "swims on the water, left" },
        water: { x: 540, y: 680, floats: true, behind: true, says: "swims on the water" },
        "water-right": { x: 830, y: 680, floats: true, behind: true, says: "swims on the water, right" },
        "under-left": { x: 250, y: 960, says: "below the surface, left" },
        under: { x: 540, y: 980, says: "below the surface" },
        "under-right": { x: 830, y: 960, says: "below the surface, right" },
        "ground-left": { x: 250, y: 1790, stands: true, says: "on the ground of the sea, left (below the captions)" },
        ground: { x: 540, y: 1810, stands: true, says: "on the ground of the sea" },
        "ground-right": { x: 840, y: 1790, stands: true, says: "on the ground of the sea, right" },
    };
    readonly back = [
        heaven(heavenOf),
        starry(90, HORIZON),
        wandering(0.2, {
            colors: (time) => LIGHT[time].clouds,
            from: 370,
            to: 520,
            wide: [230, 560],
            gap: 400,
            speed: 9,
            seed: 4,
        }),
        layer(0.3, farWater),
        layer(0.92, farEdge),
    ];
    override readonly middle = [
        layer(1, water),
        layer(0.8, beams),
        layer(0.7, farGround),
        layer(0.85, fish),
        layer(1, ground),
    ];
    override readonly front = [layer(1.15, bubbles)];

    override swell(x: number, at: number): number {
        return swell(x, at);
    }
}
