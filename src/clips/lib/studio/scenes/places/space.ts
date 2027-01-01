import type { SKRSContext2D } from "@napi-rs/canvas";
import { chance } from "../../paint/motion";
import { dotted, glow, type Stops, sprite, wash } from "../brush";
import { type Air, Place, type Spot, type Time } from "../place";
import { layer, still } from "./heaven";
import { stars } from "./night";

const SKY: Stops = [
    [-900, "#05061f"],
    [400, "#10104a"],
    [1100, "#251a66"],
    [1920, "#0d0b36"],
];
/** The ball of the earth, large enough that its edge is an arc through the picture. */
const EARTH = { x: 540, y: 1660, radius: 840 };
const AIR = 150;

function space(context: SKRSContext2D, { box, size }: Air): void {
    wash(context, box, SKY, size);
    glow(context, { x: 160, y: 760, radius: 620, color: "#5a2f9c", strength: 0.55 });
    glow(context, { x: 980, y: 340, radius: 520, color: "#1f5fae", strength: 0.5 });
}

function farBall(context: SKRSContext2D, { at }: Air): void {
    // A small planet with a ring, for the depth.
    const [x, y] = [905, 190 + 6 * Math.sin(at * 0.5)];
    const ring = (front: boolean) => {
        context.beginPath();
        context.ellipse(x, y, 118, 30, -0.32, front ? 0 : Math.PI, front ? Math.PI : 2 * Math.PI);
        context.strokeStyle = "#ffd9a0";
        context.lineWidth = 13;
        context.stroke();
    };
    ring(false);
    const ball = sprite("ringed", { width: 260, height: 260 }, (inner, canvas) => {
        inner.scale(2, 2);
        inner.beginPath();
        inner.arc(65, 65, 62, 0, 7);
        inner.fillStyle = "#ff9a6b";
        inner.fill();
        inner.globalCompositeOperation = "source-atop";
        inner.fillStyle = "#ffbf8a";
        inner.fillRect(0, 30, 130, 16);
        inner.fillRect(0, 74, 130, 12);
        inner.globalCompositeOperation = "source-over";
        dotted(canvas, "#8a2f6b", (px, py) => Math.max(0, px * 0.9 + py * 0.5 - 0.62));
    });
    context.drawImage(ball, x - 65, y - 65, 130, 130);
    ring(true);
}

/** Lands with coasts: the middle, the size, how wide they are, and a seed for their bays. */
const LANDS = [
    [-330, -560, 210, 1.35, 3],
    [310, -590, 230, 1.2, 8],
    [20, -250, 210, 0.9, 5],
    [-600, -210, 170, 0.8, 12],
    [560, -200, 160, 1, 17],
    [60, -700, 60, 1.6, 21],
    [-90, 180, 230, 1.3, 27],
    [470, 260, 150, 1.1, 31],
] as const;

function coast(context: SKRSContext2D, [x, y, size, wide, seed]: (typeof LANDS)[number], less: number): void {
    context.moveTo(x + size * wide * less, y);

    for (let step = 0; step <= 90; step++) {
        const turn = (step / 90) * 2 * Math.PI;
        const bay =
            1 +
            0.2 * Math.sin(turn * 2 + seed) +
            0.15 * Math.sin(turn * 3 + seed * 2.3) +
            0.09 * Math.sin(turn * 7 + seed * 1.7) +
            0.05 * Math.sin(turn * 13 + seed);
        const far = size * bay * less - (1 - less) * 40;
        context.lineTo(x + Math.cos(turn) * far * wide, y + Math.sin(turn) * far);
    }

    context.closePath();
}

/** Painted once in the size in which it is seen, with its lands, its clouds and the shade on one side. */
const earth = (time: Time) =>
    sprite(`earth/${time}`, { width: 2 * EARTH.radius, height: 2 * EARTH.radius }, (context, canvas) => {
        const isNight = time === "night";
        const { radius } = EARTH;
        context.translate(radius, radius);
        const sea = context.createRadialGradient(-200, -560, 60, 0, 0, radius);
        sea.addColorStop(0, isNight ? "#2f62b8" : "#58c4ff");
        sea.addColorStop(0.6, isNight ? "#1c3f8f" : "#2b8fe8");
        sea.addColorStop(1, isNight ? "#122a6b" : "#1b62c4");
        context.beginPath();
        context.arc(0, 0, radius, 0, 7);
        context.fillStyle = sea;
        context.fill();
        context.globalCompositeOperation = "source-atop";

        for (const [color, less] of [
            [isNight ? "#4f8fc8" : "#8fe0f5", 1.07],
            [isNight ? "#1f5a6b" : "#3f9f5a", 1],
            [isNight ? "#2f7478" : "#74cc68", 0.88],
        ] as const) {
            context.beginPath();

            for (const land of LANDS) {
                coast(context, land, less);
            }

            context.fillStyle = color;
            context.fill();
        }

        if (isNight) {
            context.fillStyle = "#ffe08a";

            for (let light = 0; light < 90; light++) {
                const [x, y, size] = LANDS[light % 5] ?? LANDS[0];
                context.beginPath();
                context.arc(
                    x + (chance(light) - 0.5) * size * 1.5,
                    y + (chance(light + 200) - 0.5) * size * 1.5,
                    3 + 4 * chance(light + 9),
                    0,
                    7
                );
                context.fill();
            }
        }

        context.fillStyle = isNight ? "#ffffff30" : "#ffffffd8";

        for (const [x, y, wide] of [
            [-520, -420, 230],
            [-60, -700, 260],
            [330, -400, 220],
            [80, -440, 170],
            [520, -540, 150],
            [-250, -330, 190],
        ] as const) {
            context.beginPath();
            context.roundRect(x - wide / 2, y, wide, 34, 17);
            context.roundRect(x - wide * 0.3, y - 26, wide * 0.7, 34, 17);
            context.roundRect(x - wide * 0.1, y + 26, wide * 0.62, 28, 14);
            context.fill();
        }

        context.globalCompositeOperation = "source-over";
        dotted(canvas, "#0c1a5c", (px, py) => Math.max(0, px * 0.8 + py * 1.3 - 0.86));
    });

function planet(context: SKRSContext2D, { time }: Air): void {
    const { x, y, radius } = EARTH;

    // The air is a thin skin of light, in three steps.
    for (const [far, alpha] of [
        [AIR, "2e"],
        [AIR * 0.62, "3c"],
        [AIR * 0.28, "58"],
    ] as const) {
        context.beginPath();
        context.arc(x, y, radius + far, 0, 7);
        context.fillStyle = `${time === "sunset" ? "#ff9f6b" : "#6fc8ff"}${alpha}`;
        context.fill();
    }

    context.drawImage(earth(time), x - radius, y - radius);
}

function dust(context: SKRSContext2D, { box, at }: Air): void {
    context.fillStyle = "#ffffff";

    for (let grain = 0; grain < 14; grain++) {
        const x = box.left + ((chance(grain) * 1400 + at * (12 + 16 * chance(grain + 4))) % 1400) - 100;
        context.globalAlpha = 0.25 + 0.35 * chance(grain + 8);
        context.beginPath();
        context.arc(x, 150 + 1000 * chance(grain + 20), 3 + 5 * chance(grain + 30), 0, 7);
        context.fill();
    }

    context.globalAlpha = 1;
}

/** Space over the edge of the earth, with its thin skin of air. */
export class Space extends Place {
    readonly id = "space";
    readonly about =
        "Dark space with stars, and the large round edge of the earth from the middle down, with its thin skin of air. Good for the sun, the moon, light on its way, and how thin the air is.";
    readonly reach = { top: 700, bottom: 1060 };
    readonly spots: Record<string, Spot> = {
        "far-left": { x: 230, y: 420, says: "in space, left" },
        far: { x: 540, y: 330, says: "in space, over the earth" },
        "far-right": { x: 840, y: 420, says: "in space, right" },
        "side-left": {
            x: 130,
            y: 770,
            says: "in space at the left edge, low: from here light goes a long way through the air",
        },
        "side-right": { x: 960, y: 770, says: "in space at the right edge, low" },
        air: { x: 540, y: 740, scale: 0.5, says: "in the skin of air over the earth" },
        "air-left": { x: 330, y: 780, scale: 0.5, says: "in the skin of air, left" },
        "air-right": { x: 760, y: 780, scale: 0.5, says: "in the skin of air, right" },
        "earth-top": { x: 540, y: 826, stands: true, scale: 0.62, says: "stands on the top of the earth" },
        "earth-left": { x: 270, y: 868, stands: true, scale: 0.62, says: "stands on the earth, left" },
        "earth-right": { x: 810, y: 868, stands: true, scale: 0.62, says: "stands on the earth, right" },
        "earth-front": { x: 540, y: 1040, says: "in front of the earth" },
    };
    override readonly times: readonly Time[] = ["day", "sunset", "night"];
    readonly back = [
        still(space),
        layer(0.05, (context, { box, at }) => stars(context, box, at, { count: 150, foot: 1500 })),
        layer(0.3, farBall),
        layer(1, planet),
    ];
    override readonly front = [layer(1.25, dust)];
}
