import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { chance, mixed } from "../../paint/motion";
import { along, below, type CloudColors, ridge, type Stops, scattered } from "../brush";
import { bush, fir, flower, grass } from "../flora";
import { type Air, Place, type Spot, type Time } from "../place";
import type { Point } from "../view";
import { type Heaven, heaven, layer, starry, wandering } from "./heaven";
import { peak } from "./peak";

interface Light {
    sky: Stops;
    clouds: CloudColors;
    disc: { x: number; y: number; radius: number; color: string; around: string };
    far: readonly [string, string];
    rock: readonly [light: string, dark: string];
    snow: readonly [light: string, dark: string];
    /** The land from the back to the front. */
    land: readonly [string, string, string, string];
    edge: string;
    firs: readonly [string, string];
    river: readonly [edge: string, water: string, light: string];
    sand: string;
    sea: readonly [string, string];
}

const LIGHT: Record<Time, Light> = {
    day: {
        sky: [
            [-900, "#1f7fe0"],
            [100, "#4db4f7"],
            [620, "#c9eefd"],
        ],
        clouds: { light: "#ffffff", middle: "#eef8ff", shade: "#c0dcf2" },
        disc: { x: 860, y: 190, radius: 78, color: "#fff8dc", around: "#fff2b8" },
        far: ["#9cc3e6", "#86b0da"],
        rock: ["#9a93c4", "#6a639c"],
        snow: ["#ffffff", "#cfdcf7"],
        land: ["#3f9f78", "#4fb56b", "#72c95f", "#96d861"],
        edge: "#cdf08a",
        firs: ["#1f6f52", "#3a9a5f"],
        river: ["#1f86cf", "#43b9f2", "#d6f4ff"],
        sand: "#f5d99a",
        sea: ["#2aa6e0", "#1574c4"],
    },
    sunset: {
        sky: [
            [-900, "#2c2470"],
            [0, "#6a3a93"],
            [300, "#e0607f"],
            [620, "#ffc27a"],
        ],
        clouds: { light: "#ffd9ac", middle: "#ff9f86", shade: "#b05a92" },
        disc: { x: 820, y: 430, radius: 100, color: "#fff2ba", around: "#ffc266" },
        far: ["#c96a93", "#a9558c"],
        rock: ["#a45a8f", "#5f3a78"],
        snow: ["#ffd9c2", "#c98ab8"],
        land: ["#4a3a78", "#5f4583", "#7d5488", "#a0688a"],
        edge: "#ffb784",
        firs: ["#33265f", "#573a78"],
        river: ["#7a4a9c", "#e07a90", "#ffe0b8"],
        sand: "#d99a8a",
        sea: ["#a0588f", "#5a3a80"],
    },
    night: {
        sky: [
            [-900, "#050824"],
            [100, "#111a52"],
            [620, "#3a55a4"],
        ],
        clouds: { light: "#6a7ec4", middle: "#4b5ea6", shade: "#2a397a" },
        disc: { x: 850, y: 200, radius: 74, color: "#fff4cf", around: "#a9baff" },
        far: ["#33498f", "#293c7c"],
        rock: ["#4a5a9f", "#2c386f"],
        snow: ["#c3d0f7", "#7f90cf"],
        land: ["#17305c", "#1b3a66", "#21476f", "#2a5678"],
        edge: "#5f8fbf",
        firs: ["#0d1f44", "#1d3a66"],
        river: ["#1d3f86", "#3a6fc0", "#cfe0ff"],
        sand: "#5a6a98",
        sea: ["#1d4586", "#10295c"],
    },
};

const COAST = 1640;

/** The middle of the river and half its width, from the spring to the sea. It comes nearer, so it gets wider. */
const BENDS: ReadonlyArray<readonly [y: number, x: number, half: number]> = [
    [560, 600, 10],
    [640, 520, 20],
    [740, 640, 34],
    [860, 420, 52],
    [1000, 560, 74],
    [1140, 690, 98],
    [1300, 470, 124],
    [1480, 560, 156],
    [COAST + 40, 540, 230],
];

function riverAt(y: number): { x: number; half: number } {
    const next = Math.min(
        BENDS.length - 1,
        Math.max(
            1,
            BENDS.findIndex(([height]) => height >= y)
        )
    );
    const [from, to] = [BENDS[next - 1], BENDS[next]];

    if (!from || !to) {
        return { x: 540, half: 100 };
    }

    const share = Math.min(1, Math.max(0, (y - from[0]) / (to[0] - from[0])));
    const smooth = share * share * (3 - 2 * share);
    return { x: mixed(from[1], to[1], smooth), half: mixed(from[2], to[2], share) };
}

const heavenOf = (time: Time): Heaven => {
    const { sky, disc } = LIGHT[time];
    return { sky, disc: { ...disc, reach: disc.radius * 5 } };
};

function farRange(context: SKRSContext2D, { box, time }: Air): void {
    const { far, snow } = LIGHT[time];
    const pale = snow.map((color) => blend(color, far[0], 0.35)) as [string, string];
    scattered(box, { gap: 260, seed: 5, room: 300 }, (x, index, luck) => {
        peak(context, x, 760, 260 + 150 * luck, 210 + 60 * luck, { rock: [far[0], far[1]], snow: pale }, index);
    });
}

function bigPeaks(context: SKRSContext2D, { box, time }: Air): void {
    const light = LIGHT[time];
    peak(context, 260, 900, 520, 420, light, 2);
    peak(context, 980, 900, 470, 400, light, 5);
    peak(context, 590, 860, 640, 430, light, 1);
    scattered({ ...box, left: box.left, right: box.right }, { gap: 700, seed: 40, room: 500 }, (x, index, luck) => {
        if (x < -200 || x > 1400) {
            peak(context, x, 900, 420 + 160 * luck, 400, light, index);
        }
    });
}

const LINES = [
    [690, ridge(2, { high: 34, wide: 240 })],
    [880, ridge(6, { high: 38, wide: 300 })],
    [1130, ridge(4, { high: 40, wide: 360 })],
    [1400, ridge(9, { high: 36, wide: 420 })],
] as const;

function land(context: SKRSContext2D, { box, time }: Air): void {
    const { land: colors, edge, sand } = LIGHT[time];

    for (const [index, [height, line]] of LINES.entries()) {
        // Only down to the next one, because that one covers the rest.
        const foot = Math.min(box.bottom, (LINES[index + 1]?.[0] ?? COAST) + 70);
        below(context, { ...box, bottom: foot }, (x) => height + line(x), colors[index] ?? "");
        along(context, box, (x) => height + line(x) + 4, { color: `${edge}70`, wide: 7 + index });
    }

    below(
        context,
        { ...box, bottom: Math.min(box.bottom, COAST + 60) },
        (x) => COAST - 60 + 16 * Math.sin(x / 170),
        sand
    );
}

/** Its bed, the water, and strokes of light that run down with it. */
function river(context: SKRSContext2D, { box, time, at }: Air): void {
    const [edge, water, light] = LIGHT[time].river;
    const [top, bottom] = [Math.max(560, box.top - 40), Math.min(COAST + 40, box.bottom + 40)];

    if (bottom <= top) {
        return;
    }

    for (const [color, more] of [
        [LIGHT[time].sand, 1.32],
        [edge, 1.1],
        [water, 0.94],
    ] as const) {
        context.beginPath();

        for (let y = top; y <= bottom; y += 16) {
            const { x, half } = riverAt(y);
            context.lineTo(x - half * more, y);
        }

        for (let y = bottom; y >= top; y -= 16) {
            const { x, half } = riverAt(y);
            context.lineTo(x + half * more, y);
        }

        context.closePath();
        context.fillStyle = color;
        context.fill();
    }

    context.strokeStyle = light;
    context.lineCap = "round";

    for (let stroke = 0; stroke < 30; stroke++) {
        const share = (chance(stroke) + at * 0.11) % 1;
        const y = 580 + share ** 1.5 * (COAST - 560);
        const long = 14 + 70 * share;
        const side = (chance(stroke + 50) - 0.5) * 1.35;
        context.globalAlpha = 0.75 * Math.min(1, share * 6);
        context.lineWidth = 2 + 8 * share;
        context.beginPath();

        for (const step of [0, 0.2, 0.4, 0.6, 0.8, 1]) {
            const { x, half } = riverAt(y + step * long);
            context.lineTo(x + side * half, y + step * long);
        }

        context.stroke();
    }

    context.globalAlpha = 1;
}

/** Firs and stones on both sides, never in the river. */
function banks(context: SKRSContext2D, { box, time, at }: Air): void {
    const { firs, rock, land: colors } = LIGHT[time];

    for (const [index, [height, line]] of LINES.entries()) {
        const near = 0.42 + index * 0.24;
        scattered(box, { gap: 62 + index * 34, seed: 60 + index * 7, room: 160 }, (x, count, luck) => {
            const foot = height + line(x) + 40 + 120 * chance(count + index * 9) * near;
            const { x: middle, half } = riverAt(foot);

            if (Math.abs(x - middle) < half * 1.32 + 60 * near || foot > COAST - 110) {
                return;
            }

            if (luck > 0.38) {
                fir(context, x, foot, (110 + 90 * luck) * near, firs);
            } else if (luck > 0.2) {
                bush(context, x, foot, 40 * near, [firs[1], blend(firs[1], colors[index] ?? "", 0.5)]);
            } else if (luck > 0.08) {
                context.fillStyle = rock[1];
                context.beginPath();
                context.ellipse(x, foot, 30 * near, 20 * near, 0, Math.PI, 0);
                context.fill();
                context.fillStyle = rock[0];
                context.beginPath();
                context.ellipse(x + 5 * near, foot, 22 * near, 15 * near, 0, Math.PI, 0);
                context.fill();
            }
        });
    }

    context.beginPath();
    scattered(box, { gap: 84, seed: 91 }, (x, index, luck) => {
        const foot = 1450 + 110 * chance(index);
        const { x: middle, half } = riverAt(foot);

        if (Math.abs(x - middle) > half * 1.4 + 30) {
            grass(context, x, foot, 24 + 14 * luck, 0.16 * Math.sin(at * 1.5 + index));
        }
    });
    context.fillStyle = firs[1];
    context.fill();
    scattered(box, { gap: 210, seed: 97 }, (x, index, luck) => {
        const foot = 1500 + 60 * luck;
        const { x: middle, half } = riverAt(foot);

        if (Math.abs(x - middle) > half * 1.4 + 40) {
            flower(
                context,
                x,
                foot,
                26,
                time === "day" ? (index % 2 ? "#ffffff" : "#ff8fab") : blend("#ff8fab", colors[3], 0.5)
            );
        }
    });
}

function sea(context: SKRSContext2D, air: Air): void {
    const { box, time, at } = air;
    const { sea: colors, river: tones } = LIGHT[time];

    for (let index = 0; index < 9; index++) {
        const deep = index / 8;
        const color =
            deep < 0.4 ? blend(colors[0], colors[1], deep / 0.4) : blend(colors[1], "#06183f", (deep - 0.4) * 0.6);

        if (index === 2) {
            boat(context, air);
        }

        const line = (x: number) =>
            COAST +
            10 +
            index * 92 +
            12 * Math.sin(x / 90 + at * (1.6 - index * 0.2) + index * 2) +
            6 * Math.sin(x / 37 - at * 2);
        below(
            context,
            index < 8 ? { ...box, bottom: Math.min(box.bottom, COAST + 150 + index * 92) } : box,
            line,
            color,
            24
        );
        along(context, box, line, {
            color: `${tones[2]}${index === 0 ? "ff" : "80"}`,
            wide: index === 0 ? 11 : 6,
            step: 18,
        });
    }
}

/** A sailing boat far out, so that the water has a size. */
function boat(context: SKRSContext2D, { box, time, at }: Air): void {
    const { firs, sand } = LIGHT[time];
    const x = box.left + ((((at * 26 + 700) % 1700) + 1700) % 1700) - 250;
    const y = COAST + 150 + 8 * Math.sin(at * 1.7);
    context.save();
    context.translate(x, y);
    context.rotate(0.05 * Math.sin(at * 1.3));
    context.fillStyle = time === "night" ? "#8fa3dc" : "#ffffff";
    context.beginPath();
    context.moveTo(6, -14);
    context.lineTo(6, -150);
    context.quadraticCurveTo(84, -70, 78, -14);
    context.closePath();
    context.fill();
    context.fillStyle = time === "night" ? "#c05f7a" : "#ff6f6a";
    context.beginPath();
    context.moveTo(-6, -14);
    context.lineTo(-6, -130);
    context.quadraticCurveTo(-58, -60, -58, -14);
    context.closePath();
    context.fill();
    context.fillStyle = blend("#8a4a34", firs[0], time === "day" ? 0 : 0.4);
    context.beginPath();
    context.moveTo(-84, -8);
    context.lineTo(98, -8);
    context.quadraticCurveTo(76, 40, 44, 42);
    context.lineTo(-44, 42);
    context.quadraticCurveTo(-74, 34, -84, -8);
    context.fill();
    context.fillStyle = sand;
    context.fillRect(-82, -8, 178, 9);
    context.restore();
}

const RIVER_SPOTS = ["river-top", "river", "river-low", "river-mouth"] as const;

/** A river from the mountains to the sea, all in one picture. */
export class Mountains extends Place {
    readonly id = "mountains";
    readonly about =
        "High mountains with snow, and a river that winds from them through green land down to the sea at the lower edge. Whoever goes along river spots follows its bends.";
    readonly reach = { top: 700, bottom: 1560 };
    override readonly rainsTo = 1180;
    readonly spots: Record<string, Spot> = {
        "sky-left": { x: 250, y: 300, says: "in the sky over the mountains, left" },
        sky: { x: 560, y: 270, says: "in the sky over the mountains" },
        "sky-right": { x: 840, y: 280, says: "in the sky, right" },
        peak: { x: 590, y: 520, stands: true, scale: 0.6, says: "on the slope of the highest mountain" },
        "river-top": { x: 600, y: 700, scale: 0.5, says: "in the river near its spring (small, far)" },
        river: { x: 440, y: 890, scale: 0.72, says: "in the river, in the middle of the land" },
        "river-low": { x: 670, y: 1110, scale: 0.9, says: "in the river, wide and near" },
        "river-mouth": {
            x: 540,
            y: 1660,
            says: "where the river meets the sea (below the captions; good with a camera that goes there)",
        },
        "under-land": { x: 540, y: 2700, says: "below the picture: a level starts here when it rises over the land" },
        "bank-left": { x: 200, y: 1080, stands: true, scale: 0.9, says: "on the land left of the river" },
        "bank-right": { x: 890, y: 960, stands: true, scale: 0.8, says: "on the land right of the river" },
        sea: { x: 540, y: 1800, floats: true, says: "in the sea at the lower edge" },
    };
    readonly back = [
        heaven(heavenOf),
        starry(80, 620),
        wandering(0.1, {
            colors: (time) => LIGHT[time].clouds,
            from: 220,
            to: 360,
            wide: [240, 430],
            gap: 520,
            speed: 8,
            seed: 8,
        }),
        layer(0.3, farRange),
        layer(0.6, bigPeaks),
        layer(1, land),
        layer(1, river),
        layer(1, banks),
        layer(1, sea),
    ];

    override swell(x: number, at: number): number {
        return 10 * Math.sin(x / 90 + at * 1.6);
    }

    override way(from: string, to: string): readonly Point[] | null {
        const [start, end] = [this.spots[from]?.y, this.spots[to]?.y];
        const isRiver = (name: string) => name === "sea" || RIVER_SPOTS.some((spot) => spot === name);

        if (start === undefined || end === undefined || !isRiver(from) || !isRiver(to)) {
            return null;
        }

        const steps = Math.max(2, Math.round(Math.abs(end - start) / 40));
        return Array.from({ length: steps - 1 }, (_, step) => {
            const y = mixed(start, end, (step + 1) / steps);
            return { x: riverAt(Math.min(COAST, y)).x, y };
        });
    }
}
