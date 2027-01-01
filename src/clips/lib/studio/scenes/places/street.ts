import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend, darker } from "../../paint/colors";
import { chance } from "../../paint/motion";
import { type CloudColors, circles, glow, type Stops, scattered } from "../brush";
import { bush, leafy } from "../flora";
import { type Air, Place, type Spot, type Time } from "../place";
import { type Heaven, heaven, layer, starry, wandering } from "./heaven";

/** The line on which everybody stands: above the captions, so that the road is behind them. */
const WALK = 1160;

interface Light {
    sky: Stops;
    clouds: CloudColors;
    disc: { x: number; y: number; radius: number; color: string; around: string };
    far: readonly [string, string];
    walls: readonly string[];
    roofs: readonly string[];
    /** How much of the night lies on everything. */
    tone: readonly [color: string, share: number];
    window: readonly [dark: string, lit: string];
    walk: string;
    road: string;
    stripe: string;
    trees: readonly [string, string];
}

const WALLS = ["#ffd9a0", "#ff9f8a", "#9fd8d0", "#c9b8f0", "#ffe8c2", "#8fc4f0", "#f7b0c4"];
const ROOFS = ["#d9503f", "#7a4f9c", "#3f7fb8", "#c4633a"];
const LIGHT: Record<Time, Light> = {
    day: {
        sky: [
            [-900, "#1f7fe0"],
            [200, "#5fbcf9"],
            [1000, "#e4f6ff"],
        ],
        clouds: { light: "#ffffff", middle: "#eef8ff", shade: "#c0dcf2" },
        disc: { x: 860, y: 210, radius: 80, color: "#fff8dc", around: "#fff2b8" },
        far: ["#b8dcf5", "#9cc9ec"],
        walls: WALLS,
        roofs: ROOFS,
        tone: ["#ffffff", 0],
        window: ["#5f8fc4", "#d9f2ff"],
        walk: "#e6dccb",
        road: "#5b6080",
        stripe: "#fff3cf",
        trees: ["#2f8f4e", "#5fc061"],
    },
    sunset: {
        sky: [
            [-900, "#2c2470"],
            [100, "#8a3f93"],
            [600, "#ff7f66"],
            [1000, "#ffd28a"],
        ],
        clouds: { light: "#ffd9ac", middle: "#ff9f86", shade: "#b05a92" },
        disc: { x: 760, y: 760, radius: 110, color: "#fff2ba", around: "#ffc266" },
        far: ["#d9708a", "#b85a8a"],
        walls: WALLS,
        roofs: ROOFS,
        tone: ["#7a2f7a", 0.42],
        window: ["#7a4a80", "#ffe08a"],
        walk: "#c48a8f",
        road: "#4a2f63",
        stripe: "#ffcf9f",
        trees: ["#4a2a63", "#7a4070"],
    },
    night: {
        sky: [
            [-900, "#050824"],
            [200, "#121a54"],
            [1000, "#3f58a8"],
        ],
        clouds: { light: "#6a7ec4", middle: "#4b5ea6", shade: "#2a397a" },
        disc: { x: 850, y: 210, radius: 76, color: "#fff4cf", around: "#a9baff" },
        far: ["#2f4389", "#243672"],
        walls: WALLS,
        roofs: ROOFS,
        tone: ["#141c55", 0.68],
        window: ["#1a2458", "#ffd86b"],
        walk: "#3a4680",
        road: "#1a2049",
        stripe: "#8fa0dc",
        trees: ["#10204a", "#24406b"],
    },
};

const heavenOf = (time: Time): Heaven => {
    const { sky, disc } = LIGHT[time];
    return { sky, disc: { ...disc, reach: disc.radius * 5 } };
};

/** Towers of a city, far away, in two tones. */
function skyline(context: SKRSContext2D, { box, time }: Air): void {
    const { far } = LIGHT[time];

    for (const [index, color] of far.entries()) {
        context.fillStyle = color;
        scattered(box, { gap: 92 + 20 * index, seed: 20 + index * 9, room: 140 }, (x, count, luck) => {
            const [wide, high] = [70 + 60 * chance(count + 3), (index === 0 ? 210 : 90) + 230 * luck];
            const top = WALK - 210 - high;
            context.fillRect(x - wide / 2, top, wide, high + 300);

            if (luck > 0.6) {
                context.fillRect(x - 4, top - 44, 8, 50);
            } else if (luck < 0.25) {
                context.fillRect(x - wide * 0.3, top - 18, wide * 0.6, 20);
            }
        });
    }
}

const FLOOR = 88;

/** A house of the row: its own color, floors, roof and windows, some of them lit. */
function rowHouse(context: SKRSContext2D, x: number, wide: number, index: number, time: Time): void {
    const { walls, roofs, tone, window } = LIGHT[time];
    const tinted = (color: string) => blend(color, tone[0], tone[1]);
    const seed = index * 7;
    const floors = 2 + Math.floor(chance(seed) * 3);
    const high = floors * FLOOR + 70;
    const foot = WALK - 26;
    const wall = tinted(walls[((index % walls.length) + walls.length) % walls.length] ?? "");
    const roof = tinted(roofs[Math.floor(chance(seed + 1) * roofs.length)] ?? "");
    const top = foot - high;
    context.fillStyle = wall;
    context.fillRect(x, top, wide, high);
    context.fillStyle = darker(wall, 0.09);
    context.fillRect(x + wide * 0.82, top, wide * 0.18, high);
    context.fillStyle = roof;

    if (chance(seed + 2) > 0.45) {
        context.beginPath();
        context.moveTo(x - 10, top + 6);
        context.lineTo(x + wide / 2, top - wide * 0.42);
        context.lineTo(x + wide + 10, top + 6);
        context.closePath();
        context.fill();
    } else {
        context.fillRect(x - 8, top - 22, wide + 16, 34);
        context.fillRect(x + wide * 0.68, top - 64, 30, 50);
    }

    const columns = Math.max(2, Math.floor(wide / 84));
    const step = wide / columns;

    for (let floor = 0; floor < floors; floor++) {
        for (let column = 0; column < columns; column++) {
            const [left, high2] = [x + step * (column + 0.5) - 20, top + 34 + floor * FLOOR];
            context.fillStyle = "#ffffffb0";
            context.fillRect(left - 5, high2 - 5, 50, 62);
            context.fillStyle =
                chance(seed + floor * 5 + column) > (time === "day" ? 0.3 : 0.5) ? window[1] : window[0];
            context.fillRect(left, high2, 40, 52);
        }
    }

    // A shop with an awning, or a door.
    const door = x + wide * 0.5;
    context.fillStyle = darker(roof, 0.2);
    context.beginPath();
    context.roundRect(door - 24, foot - 76, 48, 76, [20, 20, 0, 0]);
    context.fill();

    if (chance(seed + 4) > 0.5) {
        for (let stripe = 0; stripe < 6; stripe++) {
            context.fillStyle = stripe % 2 === 0 ? roof : tinted("#ffffff");
            context.beginPath();
            context.roundRect(door - 78 + stripe * 26, foot - 106, 26, 36, [0, 0, 13, 13]);
            context.fill();
        }
    }
}

function houses(context: SKRSContext2D, { box, time }: Air): void {
    const gap = 250;

    for (let index = Math.floor(box.left / gap) - 1; index <= Math.ceil(box.right / gap); index++) {
        rowHouse(context, index * gap, gap - 10, index, time);
    }
}

/** Lamps and trees on the pavement, behind the actors. */
function lamps(context: SKRSContext2D, { box, time }: Air): void {
    const { trees, tone } = LIGHT[time];
    scattered(box, { gap: 380, seed: 33, room: 200 }, (x, index) => {
        if (index % 2 === 0) {
            leafy(context, x, WALK - 6, 250, trees);
            return;
        }

        const pole = blend("#3f4a6b", tone[0], tone[1] * 0.6);
        context.fillStyle = pole;
        context.fillRect(x - 6, WALK - 330, 12, 326);
        context.fillRect(x - 6, WALK - 334, 66, 10);
        context.beginPath();
        context.moveTo(x + 34, WALK - 326);
        context.lineTo(x + 84, WALK - 326);
        context.lineTo(x + 74, WALK - 298);
        context.lineTo(x + 44, WALK - 298);
        context.closePath();
        context.fill();

        if (time !== "day") {
            glow(context, { x: x + 59, y: WALK - 290, radius: 130, color: "#ffe08a", strength: 0.85 });
        }
    });
}

function car(context: SKRSContext2D, x: number, foot: number, color: string, at: number): void {
    context.save();
    context.translate(x, foot + 2 * Math.sin(at * 16));
    context.fillStyle = "#0a0f2a30";
    context.fillRect(-150, -8, 300, 14);
    context.fillStyle = color;
    context.beginPath();
    context.roundRect(-150, -84, 300, 62, [30, 26, 14, 14]);
    context.fill();
    context.beginPath();
    context.moveTo(-96, -80);
    context.quadraticCurveTo(-78, -142, -36, -142);
    context.lineTo(44, -142);
    context.quadraticCurveTo(78, -142, 104, -80);
    context.closePath();
    context.fill();
    context.fillStyle = "#cdefff";
    context.beginPath();
    context.roundRect(-66, -128, 60, 46, [22, 4, 4, 4]);
    context.roundRect(6, -128, 66, 46, [4, 26, 4, 4]);
    context.fill();
    context.fillStyle = "#fff3a8";
    context.fillRect(136, -68, 14, 18);
    circles(context, [
        [-84, -22, 30],
        [88, -22, 30],
    ]);
    context.fillStyle = "#1d2140";
    context.fill();
    circles(context, [
        [-84, -22, 12],
        [88, -22, 12],
    ]);
    context.fillStyle = "#c9d4ea";
    context.fill();
    context.restore();
}

function road(context: SKRSContext2D, { box, time, at }: Air): void {
    const { walk, road: tar, stripe, trees, tone } = LIGHT[time];
    const wide = box.right - box.left;
    context.fillStyle = walk;
    context.fillRect(box.left, WALK - 30, wide, 130);
    context.fillStyle = darker(walk, 0.12);

    for (let slab = Math.floor(box.left / 120) * 120; slab < box.right; slab += 120) {
        context.fillRect(slab, WALK - 30, 5, 104);
    }

    context.fillRect(box.left, WALK + 74, wide, 28);
    context.fillStyle = tar;
    context.fillRect(box.left, WALK + 102, wide, 460);
    context.fillStyle = stripe;

    for (let dash = Math.floor(box.left / 230) * 230; dash < box.right; dash += 230) {
        context.fillRect(dash, WALK + 322, 130, 16);
    }

    // The near side of the street: a second pavement with green.
    context.fillStyle = walk;
    context.fillRect(box.left, WALK + 562, wide, 40);
    context.fillStyle = blend(trees[1], trees[0], 0.2);
    context.fillRect(box.left, WALK + 600, wide, 1200);
    const drive = ((at * 330) % 2600) - 700;
    car(context, box.left + drive, WALK + 520, blend("#ff5d5d", tone[0], tone[1] * 0.5), at);
    scattered(box, { gap: 210, seed: 51, room: 160 }, (x, _index, luck) =>
        bush(context, x, WALK + 690 + 40 * luck, 90 + 50 * luck, trees)
    );
}

/** A street in a town: the place to show how large something is. */
export class Street extends Place {
    readonly id = "street";
    readonly about =
        "A street in a town with colored houses of three to five floors, lamps, trees, a road with a car, and a skyline behind. The place to show how large, how high or how heavy something is beside houses and people.";
    readonly reach = { top: 300, bottom: 1000 };
    override readonly rainsTo = WALK;
    readonly spots: Record<string, Spot> = {
        "street-left": { x: 220, y: WALK, stands: true, says: "stands on the pavement, left" },
        street: { x: 540, y: WALK, stands: true, says: "stands on the pavement" },
        "street-right": { x: 850, y: WALK, stands: true, says: "stands on the pavement, right" },
        "roof-high": { x: 540, y: 600, says: "in the air at the height of the roofs" },
        "sky-left": { x: 250, y: 330, says: "in the sky, left" },
        sky: { x: 540, y: 320, says: "in the sky over the street" },
        "sky-right": { x: 830, y: 330, says: "in the sky, right" },
        "over-town": { x: 540, y: 190, says: "at the height of a tower, far over the roofs" },
        "under-street": { x: 540, y: 2050, says: "below the picture: a level starts here when it rises over the town" },
        "far-over-town": { x: 540, y: -60, says: "still higher: only with the camera pull" },
    };
    readonly back = [
        heaven(heavenOf),
        starry(80, 800),
        wandering(0.1, {
            colors: (time) => LIGHT[time].clouds,
            from: 270,
            to: 560,
            wide: [230, 460],
            gap: 480,
            speed: 8,
            seed: 12,
        }),
        layer(0.35, skyline),
        layer(0.95, houses),
        layer(1, road),
        layer(1, lamps),
    ];
}
