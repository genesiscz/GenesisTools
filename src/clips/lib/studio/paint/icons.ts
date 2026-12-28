import type { SKRSContext2D } from "@napi-rs/canvas";
import { darker, lighter } from "./colors";
import { droplet, face, type Mood } from "./figures";
import { blinks } from "./motion";

/** Small pictures of things, for the drawings that show several of them. Each stands on a round sticker. */
export const ICONS = [
    "question",
    "drop",
    "cloud",
    "rain",
    "sun",
    "moon",
    "sea",
    "river",
    "mountain",
    "rock",
    "salt",
    "tree",
    "house",
    "fire",
    "ice",
    "earth",
    "eye",
    "air",
] as const;
export type Icon = (typeof ICONS)[number];

interface Look {
    x: number;
    y: number;
    radius: number;
    at: number;
    /** 0..1: how awake it is. Below 1 it is pale and has its eyes shut. */
    lit?: number;
    mood?: Mood;
}

type Paint = (context: SKRSContext2D) => void;

/** All of them are drawn in a square from -100 to 100. */
function blob(context: SKRSContext2D, color: string, circles: ReadonlyArray<readonly [number, number, number]>): void {
    context.fillStyle = color;
    context.beginPath();

    for (const [x, y, radius] of circles) {
        context.moveTo(x + radius, y);
        context.arc(x, y, radius, 0, 7);
    }

    context.fill();
}

function shape(context: SKRSContext2D, color: string, points: ReadonlyArray<readonly [number, number]>): void {
    context.fillStyle = color;
    context.beginPath();

    for (const [x, y] of points) {
        context.lineTo(x, y);
    }

    context.closePath();
    context.fill();
}

function lines(context: SKRSContext2D, color: string, width: number, rows: ReadonlyArray<readonly number[]>): void {
    context.strokeStyle = color;
    context.lineWidth = width;
    context.lineCap = "round";

    for (const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] of rows) {
        context.beginPath();
        context.moveTo(x1, y1);
        context.lineTo(x2, y2);
        context.stroke();
    }
}

function waves(context: SKRSContext2D, at: number, color: string): void {
    context.strokeStyle = color;
    context.lineWidth = 17;
    context.lineCap = "round";

    for (const row of [-12, 26, 62]) {
        context.beginPath();

        for (let x = -66; x <= 66; x += 6) {
            context.lineTo(x, row + Math.sin(x / 17 + at * 4 + row) * 11);
        }

        context.stroke();
    }
}

const cloud = (context: SKRSContext2D, color: string, y: number) =>
    blob(context, color, [
        [-42, y + 12, 34],
        [0, y - 10, 48],
        [44, y + 14, 32],
        [0, y + 20, 34],
    ]);

function picture(icon: Icon, at: number): Paint {
    const PICTURES: Record<Icon, Paint> = {
        question: (c) => {
            c.fillStyle = "#231d5c";
            c.font = "150px studio-loud";
            c.textAlign = "center";
            c.fillText("?", 0, 52);
        },
        drop: (c) => droplet(c, { x: 0, y: 4, radius: 58, color: "#38a7f5" }),
        cloud: (c) => cloud(c, "#9fc4e8", -4),
        rain: (c) => {
            cloud(c, "#7f9cc4", -28);
            lines(
                c,
                "#38a7f5",
                14,
                [-42, 0, 38].map((x, i) => {
                    const fall = ((at * 90 + i * 17) % 30) - 10;
                    return [x, 34 + fall, x - 8, 58 + fall];
                })
            );
        },
        sun: (c) => {
            lines(
                c,
                "#ffab2e",
                15,
                Array.from({ length: 8 }, (_, i) => {
                    const turn = (i / 8) * 2 * Math.PI + at * 0.6;
                    return [Math.cos(turn) * 56, Math.sin(turn) * 56, Math.cos(turn) * 78, Math.sin(turn) * 78];
                })
            );
            blob(c, "#ffc93c", [[0, 0, 44]]);
        },
        moon: (c) => {
            blob(c, "#231d5c", [[0, 0, 74]]);
            blob(c, "#fff1bd", [[-4, 0, 50]]);
            blob(c, "#231d5c", [[24, -18, 40]]);
        },
        sea: (c) => waves(c, at, "#1f86d9"),
        river: (c) => {
            shape(c, "#63b64a", [
                [-70, -40],
                [70, -40],
                [70, 60],
                [-70, 60],
            ]);
            c.strokeStyle = "#38a7f5";
            c.lineWidth = 36;
            c.lineCap = "round";
            c.beginPath();
            c.moveTo(-10, -52);
            c.bezierCurveTo(60, -14, -70, 22, 14, 68);
            c.stroke();
        },
        mountain: (c) => {
            shape(c, "#7c8aa6", [
                [-78, 54],
                [-18, -58],
                [42, 54],
            ]);
            shape(c, "#5f6c89", [
                [-6, 54],
                [40, -24],
                [82, 54],
            ]);
            shape(c, "#ffffff", [
                [-40, -16],
                [-18, -58],
                [6, -14],
                [-8, -24],
                [-20, -10],
                [-30, -22],
            ]);
        },
        rock: (c) =>
            shape(c, "#8b93a3", [
                [-66, 46],
                [-54, -16],
                [-14, -48],
                [38, -36],
                [68, 12],
                [54, 46],
            ]),
        salt: (c) => {
            for (const [x, y, size] of [
                [-36, 8, 52],
                [14, -30, 44],
                [26, 26, 38],
            ] as const) {
                c.save();
                c.translate(x, y);
                c.rotate(x / 100);
                c.fillStyle = "#dfe9f6";
                c.strokeStyle = "#7d93b5";
                c.lineWidth = 7;
                c.beginPath();
                c.rect(-size / 2, -size / 2, size, size);
                c.fill();
                c.stroke();
                c.restore();
            }
        },
        tree: (c) => {
            lines(c, "#8a5a36", 26, [[0, 66, 0, 6]]);
            blob(c, "#3f9e4d", [
                [-30, 0, 34],
                [30, 0, 34],
                [0, -30, 46],
            ]);
        },
        house: (c) => {
            shape(c, "#f2e3c8", [
                [-48, -6],
                [48, -6],
                [48, 60],
                [-48, 60],
            ]);
            shape(c, "#e0533d", [
                [-68, 0],
                [0, -62],
                [68, 0],
            ]);
            shape(c, "#6a4a8c", [
                [-14, 24],
                [14, 24],
                [14, 60],
                [-14, 60],
            ]);
        },
        fire: (c) => {
            const lick = Math.sin(at * 11) * 7;
            shape(c, "#ff7a2f", [
                [-48, 40],
                [-40, -12],
                [-18, 6],
                [lick, -68],
                [26, -8],
                [46, -30],
                [50, 40],
                [22, 64],
                [-22, 64],
            ]);
            shape(c, "#ffd23c", [
                [-22, 46],
                [lick / 2, -10],
                [24, 46],
                [8, 62],
                [-10, 62],
            ]);
        },
        ice: (c) => {
            shape(c, "#bfe8ff", [
                [-56, -34],
                [34, -48],
                [56, 34],
                [-34, 52],
            ]);
            lines(c, "#ffffff", 12, [
                [-34, -18, -26, 26],
                [-12, -26, -10, -12],
            ]);
        },
        earth: (c) => {
            blob(c, "#2f9bf0", [[0, 0, 68]]);
            blob(c, "#4bb35a", [
                [-28, -22, 24],
                [-8, -34, 18],
                [26, 14, 28],
                [-22, 34, 14],
            ]);
        },
        eye: (c) => {
            c.fillStyle = "#ffffff";
            c.strokeStyle = "#16161d";
            c.lineWidth = 10;
            c.beginPath();
            c.ellipse(0, 0, 70, 42, 0, 0, 7);
            c.fill();
            c.stroke();
            blob(c, "#3b7de0", [[Math.sin(at * 2) * 14, 0, 26]]);
            blob(c, "#16161d", [[Math.sin(at * 2) * 14, 0, 12]]);
        },
        air: (c) => {
            c.strokeStyle = "#6fb1e8";
            c.lineWidth = 13;
            c.lineCap = "round";

            for (const [y, long, turn] of [
                [-34, 30, -1],
                [2, 48, -1],
                [40, 14, 1],
            ] as const) {
                c.beginPath();
                c.moveTo(-64, y);
                c.lineTo(long, y);
                c.arc(long, y + turn * 17, 17, -turn * (Math.PI / 2), turn * Math.PI, turn < 0);
                c.stroke();
            }
        },
    };
    return PICTURES[icon];
}

/** Which of them have no eyes of their own already and take a face well. */
const FACED: ReadonlySet<Icon> = new Set(["cloud", "sun", "rock", "mountain", "ice", "house"]);

export function bubble(context: SKRSContext2D, icon: Icon, { x, y, radius, at, lit = 1, mood = "happy" }: Look): void {
    context.save();
    context.translate(x, y);
    context.fillStyle = "#00000033";
    context.beginPath();
    context.arc(0, radius * 0.1, radius * 1.08, 0, 7);
    context.fill();
    context.beginPath();
    context.arc(0, 0, radius * 1.08, 0, 7);
    context.fillStyle = "#ffffff";
    context.fill();
    context.beginPath();
    context.arc(0, 0, radius * 0.97, 0, 7);
    context.fillStyle = icon === "moon" ? "#231d5c" : lighter("#38a7f5", 0.82);
    context.fill();
    context.clip();
    context.scale(radius / 100, radius / 100);
    picture(icon, at)(context);

    if (FACED.has(icon)) {
        face(context, 0, icon === "house" ? 10 : 8, 22, { mood, shut: lit < 0.5 || blinks(at, x + y) });
    }

    context.restore();

    if (lit < 1) {
        context.beginPath();
        context.arc(x, y, radius * 1.09, 0, 7);
        context.fillStyle = `${darker("#38a7f5", 0.75)}${Math.round((1 - lit) * 165)
            .toString(16)
            .padStart(2, "0")}`;
        context.fill();
    }
}
