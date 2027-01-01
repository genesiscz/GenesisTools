import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend } from "../../paint/colors";
import { circles, cloudPicture, glow, type Stops, wash } from "../brush";
import type { Time } from "../place";
import { layer, still } from "./heaven";
import { floating, Inner, soft } from "./inner";

const DROP: Stops = [
    [0, "#bff3ff"],
    [500, "#4fc4f7"],
    [1200, "#1c86dd"],
    [1920, "#0f4fa8"],
];

/** Two small balls on a large one. Far ones are pale and have no face. */
function water(context: SKRSContext2D, x: number, y: number, size: number, turn: number, tone: string): void {
    context.save();
    context.translate(x, y);
    context.rotate(turn);
    circles(context, [
        [-size * 0.86, size * 0.52, size * 0.56],
        [size * 0.86, size * 0.52, size * 0.56],
    ]);
    context.fillStyle = blend("#ffffff", tone, 0.12);
    context.fill();
    circles(context, [[0, 0, size]]);
    context.fillStyle = blend("#ff6b6b", tone, 0.25);
    context.fill();
    circles(context, [[-size * 0.32, -size * 0.36, size * 0.24]]);
    context.fillStyle = "#ffffff90";
    context.fill();
    context.restore();
}

export class InDrop extends Inner {
    readonly id = "in-drop";
    readonly about =
        "Inside a drop of water, very near: blue light, waves of light, and water molecules (a red ball with two white ones) that float around.";
    readonly back = [
        still((context, { box, size }) => {
            wash(context, box, DROP, size);
            glow(context, { x: 330, y: 260, radius: 760, color: "#ffffff", strength: 0.55 });
        }),
        layer(0.2, (context, { at }) => {
            // Light that the skin of the drop bends into nets: bands that get thick and thin.
            context.fillStyle = "#ffffff26";
            context.beginPath();

            for (let line = 0; line < 5; line++) {
                const middle = (x: number) =>
                    140 +
                    line * 330 +
                    60 * Math.sin(x / 170 + at * 0.7 + line * 1.9) +
                    34 * Math.sin(x / 71 - at * 0.9 + line);
                const half = (x: number) => 20 + 15 * Math.sin(x / 120 + at * 0.8 + line * 2.4);

                for (let x = -140; x <= 1220; x += 40) {
                    context.lineTo(x, middle(x) - half(x));
                }

                for (let x = 1220; x >= -140; x -= 40) {
                    context.lineTo(x, middle(x) + half(x));
                }

                context.closePath();
            }

            context.fill();
        }),
        layer(0.45, (context, { box, at }) => {
            floating(box, at, { count: 15, seed: 5, speed: 26 }, (x, y, luck, index) =>
                water(context, x, y, 24 + 14 * luck, at * (luck - 0.5) + index, "#4fb8f2")
            );
        }),
        layer(0.75, (context, { box, at }) => {
            floating(box, at, { count: 7, seed: 61, speed: 38 }, (x, y, luck, index) =>
                water(context, x, y, 50 + 22 * luck, at * (luck - 0.5) * 1.3 + index, "#2f9be6")
            );
        }),
    ];
    override readonly front = [
        // The round skin of the drop at the edge of the picture.
        layer(0.6, (context) => {
            context.strokeStyle = "#0c418f70";
            context.lineWidth = 260;
            context.beginPath();
            context.ellipse(540, 960, 760, 1180, 0, 0, 7);
            context.stroke();
            context.strokeStyle = "#dffaffb0";
            context.lineWidth = 16;
            context.lineCap = "round";
            context.beginPath();
            context.ellipse(540, 960, 610, 1010, 0, 1.08 * Math.PI, 1.36 * Math.PI);
            context.stroke();
            context.beginPath();
            context.ellipse(540, 960, 610, 1010, 0, 0.1 * Math.PI, 0.24 * Math.PI);
            context.stroke();
        }),
    ];
}

const MIST: Stops = [
    [0, "#eaf6ff"],
    [900, "#b9d9f2"],
    [1920, "#86b2dc"],
];
const PUFF = { light: "#ffffff", middle: "#f0f8ff", shade: "#cbe0f3" };

export class InCloud extends Inner {
    readonly id = "in-cloud";
    readonly about =
        "Inside a cloud: white mist, soft balls of cloud at the edges, beams of light and very many tiny drops that hang in the air.";
    readonly back = [
        still((context, { box, size }) => wash(context, box, MIST, size)),
        layer(0.15, (context, { at }) => {
            context.fillStyle = "#ffffff4c";
            context.beginPath();

            for (const [x, wide] of [
                [150, 130],
                [470, 90],
                [760, 170],
            ] as const) {
                const sway = 26 * Math.sin(at * 0.5 + x);
                context.moveTo(x + sway, -200);
                context.lineTo(x + sway + wide, -200);
                context.lineTo(x + sway + wide * 2.6 - 420, 2100);
                context.lineTo(x + sway - 420, 2100);
                context.closePath();
            }

            context.fill();
        }),
        layer(0.35, (context, { at }) => {
            for (const [x, y, wide, seed] of [
                [-120, 760, 700, 1],
                [820, 420, 760, 2],
                [300, 1500, 900, 3],
            ] as const) {
                context.globalAlpha = 0.75;
                context.drawImage(
                    cloudPicture(seed, PUFF),
                    x + 20 * Math.sin(at * 0.4 + seed) - wide / 2,
                    y,
                    wide,
                    wide * 0.46
                );
            }

            context.globalAlpha = 1;
        }),
        layer(0.5, (context, { box, at }) => {
            context.fillStyle = "#5fa8e0";
            context.beginPath();
            floating(box, at, { count: 70, seed: 9, speed: 22 }, (x, y, luck) => {
                context.moveTo(x + 6 + 5 * luck, y);
                context.arc(x, y, 6 + 5 * luck, 0, 7);
            });
            context.fill();
        }),
        layer(0.8, (context, { box, at }) => {
            const all: Array<readonly [number, number, number]> = [];
            floating(box, at, { count: 26, seed: 300, speed: 40 }, (x, y, luck) => all.push([x, y, 13 + 13 * luck]));
            circles(context, all);
            context.fillStyle = "#3f97de";
            context.fill();
            circles(
                context,
                all.map(([x, y, radius]) => [x - radius * 0.3, y - radius * 0.35, radius * 0.34] as const)
            );
            context.fillStyle = "#e4f7ff";
            context.fill();
        }),
    ];
    override readonly front = [
        layer(1.3, (context, { at }) => {
            for (const [x, y, wide, seed] of [
                [-60, 1890, 1000, 4],
                [1060, 1840, 900, 0],
                [1130, 210, 620, 2],
                [-90, 150, 640, 1],
            ] as const) {
                context.drawImage(
                    cloudPicture(seed, PUFF),
                    x + 26 * Math.sin(at * 0.45 + seed * 2) - wide / 2,
                    y - wide * 0.23,
                    wide,
                    wide * 0.46
                );
            }
        }),
    ];
}

const BLUE: Stops = [
    [0, "#173a86"],
    [900, "#2f78cc"],
    [1920, "#7cc4f0"],
];

function pair(
    context: SKRSContext2D,
    x: number,
    y: number,
    size: number,
    turn: number,
    [left, right]: readonly [string, string]
): void {
    const [dx, dy] = [Math.cos(turn) * size * 0.62, Math.sin(turn) * size * 0.62];
    circles(context, [[x + dx, y + dy, size]]);
    context.fillStyle = right;
    context.fill();
    circles(context, [[x - dx, y - dy, size]]);
    context.fillStyle = left;
    context.fill();
    circles(context, [[x - dx - size * 0.3, y - dy - size * 0.36, size * 0.25]]);
    context.fillStyle = "#ffffffa0";
    context.fill();
}

export class InAir extends Inner {
    readonly id = "in-air";
    readonly about =
        "Air, seen so near that one sees its molecules: bright blue, soft lights, and pairs of balls that fly around. Good for light that hits molecules, for wind, warmth and pressure.";
    override readonly times: readonly Time[] = ["day", "sunset"];
    readonly back = [
        still((context, { box, size, time }) => wash(context, box, time === "sunset" ? DUSK : BLUE, size)),
        layer(0.15, (context, { box, at, time }) => {
            floating(box, at, { count: 9, seed: 15, speed: 12 }, (x, y, luck) =>
                soft(context, x, y, 90 + 130 * luck, time === "sunset" ? "#ffc98a" : luck > 0.5 ? "#5aa4e8" : "#2458ac")
            );
        }),
        layer(0.45, (context, { box, at, time }) => {
            const tones = time === "sunset" ? (["#e88a7a", "#d9707a"] as const) : (["#5fa8e0", "#4a8fd0"] as const);
            floating(box, at, { count: 16, seed: 25, speed: 60 }, (x, y, luck, index) =>
                pair(context, x, y, 17 + 9 * luck, at * (luck - 0.5) * 2 + index, tones)
            );
        }),
        layer(0.75, (context, { box, at, time }) => {
            const tones = time === "sunset" ? (["#ffb08a", "#ef8a7a"] as const) : (["#8fe8d4", "#5cc4b8"] as const);
            floating(box, at, { count: 7, seed: 125, speed: 90 }, (x, y, luck, index) =>
                pair(context, x, y, 34 + 12 * luck, at * (luck - 0.5) * 2 + index, tones)
            );
        }),
    ];
}
const DUSK: Stops = [
    [0, "#8a3f93"],
    [900, "#ff7f66"],
    [1920, "#ffd28a"],
];
