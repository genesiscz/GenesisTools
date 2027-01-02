import type { SKRSContext2D } from "@napi-rs/canvas";
import { blend, darker } from "../../paint/colors";
import { type Box, circles, cloudPicture, glow, scattered } from "../brush";
import { fir, leafy } from "../flora";
import { type Air, Place, type Spot, type Time } from "../place";
import { cat } from "./cat";
import { layer } from "./heaven";

/** The edge of the table on which everything stands. */
const TABLE = 1120;

const LIGHT = {
    day: {
        wall: "#ffd9a6",
        tile: "#ffcb8a",
        out: ["#6cc5fb", "#e4f7ff"],
        hill: "#8fd08c",
        beam: "#fff6cf",
        tone: ["#ffffff", 0],
    },
    sunset: {
        wall: "#f0a07a",
        tile: "#e08a6a",
        out: ["#c4508c", "#ffb86a"],
        hill: "#7d3d77",
        beam: "#ffd08a",
        tone: ["#8a2f6b", 0.2],
    },
    night: {
        wall: "#4a4a86",
        tile: "#40407a",
        out: ["#0b1140", "#33498f"],
        hill: "#1d2c64",
        beam: "#b9c8ff",
        tone: ["#1a1f5c", 0.5],
    },
} as const satisfies Record<Time, unknown>;

const tinted = (color: string, time: Time) => blend(color, LIGHT[time].tone[0], LIGHT[time].tone[1]);

function wall(context: SKRSContext2D, { box, time }: Air): void {
    const light = LIGHT[time];
    context.fillStyle = light.wall;
    context.fillRect(box.left, box.top, box.right - box.left, box.bottom - box.top);
    // Tiles over the table.
    context.fillStyle = light.tile;

    for (let x = Math.floor(box.left / 120) * 120; x < box.right; x += 120) {
        for (let y = 760; y < TABLE; y += 120) {
            context.beginPath();
            context.roundRect(x + 5, y + 5, 110, 110, 12);
            context.fill();
        }
    }
}

const WINDOW = { x: 560, y: 150, wide: 400, high: 470 };

function outside(context: SKRSContext2D, { time, at }: Air): void {
    const { out, hill } = LIGHT[time];
    const { x, y, wide, high } = WINDOW;
    context.save();
    context.beginPath();
    context.roundRect(x, y, wide, high, 26);
    context.clip();
    const down = context.createLinearGradient(0, y, 0, y + high);
    down.addColorStop(0, out[0]);
    down.addColorStop(1, out[1]);
    context.fillStyle = down;
    context.fillRect(x, y, wide, high);

    if (time === "night") {
        context.fillStyle = "#fff4cf";
        context.beginPath();
        context.arc(x + 290, y + 110, 40, 0, 7);
        context.fill();
    }

    const cloud = { light: "#ffffff", middle: "#eef8ff", shade: "#c0dcf2" };
    context.globalAlpha = time === "night" ? 0.25 : 0.95;
    const drift = ((at * 14) % 700) - 200;
    context.drawImage(cloudPicture(1, cloud), x + drift, y + 90, 250, 115);
    context.drawImage(cloudPicture(3, cloud), x + ((drift + 420) % 700) - 150, y + 200, 190, 87);
    context.globalAlpha = 1;
    circles(context, [
        [x + 90, y + high + 130, 240],
        [x + 330, y + high + 170, 250],
    ]);
    context.fillStyle = hill;
    context.fill();
    const trees = [tinted("#2f8f4e", time), tinted("#56b85c", time)] as const;
    leafy(context, x + 80, y + high - 60, 130, trees);
    fir(context, x + 320, y + high - 40, 130, trees);
    context.restore();
}

function frame(context: SKRSContext2D, { time }: Air): void {
    const { x, y, wide, high } = WINDOW;
    const wood = tinted("#ffffff", time);
    context.strokeStyle = wood;
    context.lineWidth = 26;
    context.beginPath();
    context.roundRect(x, y, wide, high, 26);
    context.stroke();
    context.lineWidth = 16;
    context.beginPath();
    context.moveTo(x + wide / 2, y);
    context.lineTo(x + wide / 2, y + high);
    context.moveTo(x, y + high * 0.45);
    context.lineTo(x + wide, y + high * 0.45);
    context.stroke();
    context.fillStyle = darker(wood, 0.06);
    context.beginPath();
    context.roundRect(x - 40, y + high + 6, wide + 80, 32, 10);
    context.fill();

    // Curtains with waves at the lower edge.
    context.fillStyle = tinted("#ff8f7a", time);

    for (const side of [-1, 1]) {
        const edge = side < 0 ? x - 34 : x + wide + 34;
        context.beginPath();
        context.moveTo(edge, y - 46);
        context.lineTo(edge - side * 150, y - 46);
        context.quadraticCurveTo(edge - side * 110, y + 150, edge - side * 12, y + 260);
        context.lineTo(edge, y + 270);
        context.closePath();
        context.fill();
    }

    context.fillStyle = tinted("#8a5a3c", time);
    context.beginPath();
    context.roundRect(x - 60, y - 60, wide + 120, 18, 9);
    context.fill();
}

const JARS = [
    ["#ff8f6b", 78, 110],
    ["#7fd0c4", 64, 92],
    ["#ffd45c", 82, 126],
    ["#b79cf0", 60, 84],
] as const;

function shelf(context: SKRSContext2D, { box, time, at }: Air): void {
    for (const [row, y] of [420, 690].entries()) {
        let x = 60 + row * 30;
        const from = box.left < 0 ? -1 : 0;

        for (let index = from * 3; index < 4; index++) {
            const [color, wide, high] = JARS[(((index + row * 2) % 4) + 4) % 4] ?? JARS[0];
            const left = x + index * 100;
            context.fillStyle = tinted(color, time);
            context.beginPath();
            context.roundRect(left, y - high, wide, high, 14);
            context.fill();
            context.fillStyle = "#ffffff50";
            context.fillRect(left + 12, y - high + 18, 11, high - 36);
            context.fillStyle = tinted("#8a5a3c", time);
            context.beginPath();
            context.roundRect(left - 4, y - high - 16, wide + 8, 22, 7);
            context.fill();
        }

        x += 0;
        context.fillStyle = tinted("#a9683f", time);
        context.beginPath();
        context.roundRect(box.left - 40, y, 480 - box.left + 40, 24, 8);
        context.fill();
        context.fillStyle = tinted("#8a5030", time);
        context.fillRect(box.left, y + 24, 430 - box.left, 9);
    }

    // A lamp that swings a little.
    const swing = 0.03 * Math.sin(at * 1.1);
    context.save();
    context.translate(470, -20);
    context.rotate(swing);
    context.strokeStyle = tinted("#5a3f4f", time);
    context.lineWidth = 7;
    context.beginPath();
    context.moveTo(0, -900);
    context.lineTo(0, 170);
    context.stroke();
    context.fillStyle = tinted("#e8604a", time);
    context.beginPath();
    context.moveTo(-26, 160);
    context.lineTo(26, 160);
    context.quadraticCurveTo(84, 200, 96, 250);
    context.lineTo(-96, 250);
    context.quadraticCurveTo(-84, 200, -26, 160);
    context.fill();
    context.fillStyle = "#fff3bf";
    context.beginPath();
    context.ellipse(0, 250, 92, 15, 0, 0, 7);
    context.fill();
    context.restore();

    if (time !== "day") {
        glow(context, { x: 470, y: 300, radius: 420, color: "#ffe2a0", strength: 0.7 });
    }
}

/** The light of the window lies on the wall and over the table. */
function beam(context: SKRSContext2D, { time }: Air): void {
    context.fillStyle = `${LIGHT[time].beam}${time === "night" ? "14" : "3c"}`;
    context.beginPath();
    context.moveTo(WINDOW.x, WINDOW.y + 20);
    context.lineTo(WINDOW.x + WINDOW.wide, WINDOW.y + 40);
    context.lineTo(WINDOW.x + 180, 1500);
    context.lineTo(WINDOW.x - 420, 1500);
    context.closePath();
    context.fill();
}

function table(context: SKRSContext2D, { box, time }: Air): void {
    const wood = tinted("#c97b46", time);
    const wide = box.right - box.left;
    context.fillStyle = tinted("#e39a5c", time);
    context.fillRect(box.left, TABLE - 46, wide, 100);
    context.fillStyle = tinted("#d78c50", time);

    for (const [y, seed] of [
        [TABLE - 24, 3],
        [TABLE + 8, 9],
        [TABLE + 34, 17],
    ] as const) {
        scattered(box, { gap: 300, seed, room: 260 }, (x, _index, luck) => {
            context.beginPath();
            context.roundRect(x, y, 120 + 160 * luck, 7, 4);
            context.fill();
        });
    }

    context.fillStyle = wood;
    context.fillRect(box.left, TABLE + 54, wide, 44);
    cloth(context, box, time);
}

/** Where the cloth ends and one sees under the table. */
const HEM = 1590;
const FLOOR = 1790;
const FOLD = 90;

/** Under the table: the wall in its shade, the floor, two legs of the table and somebody who sleeps there. */
function under(context: SKRSContext2D, { box, time, at }: Air): void {
    const wide = box.right - box.left;
    context.fillStyle = tinted("#a8644a", time);
    context.fillRect(box.left, HEM - 60, wide, FLOOR - HEM + 70);
    context.fillStyle = tinted("#8f5240", time);
    context.fillRect(box.left, FLOOR - 26, wide, 26);
    context.fillStyle = tinted("#d9a06a", time);
    context.fillRect(box.left, FLOOR, wide, Math.max(0, box.bottom - FLOOR));
    context.fillStyle = tinted("#c98d58", time);

    for (let plank = Math.floor(box.left / 260) * 260; plank < box.right; plank += 260) {
        context.fillRect(plank, FLOOR, 6, 60);
        context.fillRect(plank + 130, FLOOR + 66, 6, 70);
    }

    context.fillRect(box.left, FLOOR + 60, wide, 6);
    context.fillRect(box.left, FLOOR + 136, wide, 6);
    context.fillStyle = tinted("#9a5632", time);
    context.fillRect(60, HEM - 60, 54, FLOOR - HEM + 110);
    context.fillRect(966, HEM - 60, 54, FLOOR - HEM + 110);
    cat(context, {
        x: 640,
        foot: FLOOR + 58,
        size: 1.12,
        at,
        fur: tinted("#ffa24d", time),
        dark: tinted("#e07a2f", time),
    });
    // A ball of wool that it has lost.
    context.fillStyle = tinted("#7fa8f0", time);
    context.beginPath();
    context.arc(300, FLOOR + 22, 36, 0, 7);
    context.fill();
    context.strokeStyle = tinted("#5a80d0", time);
    context.lineWidth = 6;
    context.lineCap = "round";
    context.beginPath();
    context.arc(300, FLOOR + 22, 22, 0.4, 2.6);
    context.moveTo(276, FLOOR + 8);
    context.quadraticCurveTo(304, FLOOR - 6, 326, FLOOR + 12);
    context.moveTo(330, FLOOR + 44);
    context.bezierCurveTo(400, FLOOR + 78, 420, FLOOR + 30, 470, FLOOR + 62);
    context.stroke();
}

/** A checked cloth over the front of the table, in folds, with a white edge. */
function cloth(context: SKRSContext2D, box: Box, time: Time): void {
    const [light, red] = [tinted("#fff4e2", time), tinted("#ff8a78", time)];
    const [wide, top] = [box.right - box.left, TABLE + 98];
    const hem = (more: number) => {
        context.beginPath();
        context.moveTo(box.left, top);

        for (let fold = Math.floor(box.left / FOLD) * FOLD; fold < box.right + FOLD; fold += FOLD) {
            context.lineTo(fold, HEM + more);
            context.quadraticCurveTo(fold + FOLD / 2, HEM + 44 + more, fold + FOLD, HEM + more);
        }

        context.lineTo(box.right, top);
        context.closePath();
    };
    hem(16);
    context.fillStyle = tinted("#ffffff", time);
    context.fill();
    hem(0);
    context.fillStyle = light;
    context.fill();
    context.fillStyle = `${red}78`;

    for (let x = Math.floor(box.left / 180) * 180; x < box.right; x += 180) {
        context.fillRect(x, top, 90, HEM - top);
    }

    for (let y = TABLE + 130; y < HEM - 60; y += 180) {
        context.fillRect(box.left, y, wide, 90);
    }

    // Each second fold lies in the shade of the one beside it.
    context.fillStyle = "#7a2f3a14";

    for (let fold = Math.floor(box.left / (2 * FOLD)) * 2 * FOLD; fold < box.right; fold += 2 * FOLD) {
        context.fillRect(fold + FOLD * 0.5, top, FOLD * 0.55, HEM - top);
    }

    context.fillStyle = "#3a1a2c22";
    context.fillRect(box.left, top, wide, 22);
}

/** A kitchen with a table in front, for whatever one can try at home. */
export class Kitchen extends Place {
    readonly id = "kitchen";
    readonly about =
        "A warm kitchen with a window, shelves and a wooden table in front, for an experiment that one can do at home: a glass of water, ice, fire, salt on the table.";
    readonly reach = { top: 700, bottom: 1000 };
    readonly spots: Record<string, Spot> = {
        "table-left": { x: 230, y: TABLE, stands: true, says: "stands on the table, left" },
        table: { x: 540, y: TABLE, stands: true, says: "stands on the table" },
        "table-right": { x: 850, y: TABLE, stands: true, says: "stands on the table, right" },
        "over-table": { x: 540, y: 560, says: "in the air over the table" },
        "over-table-left": { x: 240, y: 580, says: "in the air over the table, left" },
        "over-table-right": { x: 840, y: 580, says: "in the air over the table, right, before the window" },
        window: { x: 760, y: 380, scale: 0.6, depth: 0.7, says: "in the window" },
    };
    readonly back = [
        layer(0.6, wall),
        layer(0.6, outside),
        layer(0.6, frame),
        layer(0.7, shelf),
        layer(0.8, beam),
        layer(1, under),
        layer(1, table),
    ];
}
