import type { SKRSContext2D } from "@napi-rs/canvas";
import { circles, type Stops, wash } from "../brush";
import { layer, still } from "./heaven";
import { floating, Inner, soft } from "./inner";

const CELL: Stops = [
    [0, "#ffb3c7"],
    [900, "#f57fa8"],
    [1920, "#b84a93"],
];

function bean(context: SKRSContext2D, x: number, y: number, size: number, turn: number): void {
    context.save();
    context.translate(x, y);
    context.rotate(turn);
    context.beginPath();
    context.roundRect(-size, -size * 0.46, size * 2, size * 0.92, size * 0.46);
    context.fillStyle = "#e8743f";
    context.fill();
    context.beginPath();
    context.roundRect(-size * 0.86, -size * 0.32, size * 1.72, size * 0.64, size * 0.32);
    context.fillStyle = "#ffa65c";
    context.fill();
    context.strokeStyle = "#e8743f";
    context.lineWidth = size * 0.11;
    context.lineJoin = "round";
    context.beginPath();

    for (let fold = 0; fold <= 8; fold++) {
        context.lineTo(-size * 0.62 + fold * size * 0.155, (fold % 2 ? 1 : -1) * size * 0.17);
    }

    context.stroke();
    context.restore();
}

export class InCell extends Inner {
    readonly id = "in-cell";
    readonly about =
        "Inside a living cell: pink liquid, a large violet nucleus, orange power plants of the cell, small balls, and the double skin of the cell at the edge.";
    readonly back = [
        still((context, { box, size }) => wash(context, box, CELL, size)),
        layer(0.25, (context, { box, at }) => {
            floating(box, at, { count: 8, seed: 40, speed: 14 }, (x, y, luck) =>
                soft(context, x, y, 60 + 90 * luck, luck > 0.5 ? "#ffd0dc" : "#e0669f")
            );
        }),
        layer(0.45, (context, { at }) => {
            const beat = 1 + 0.012 * Math.sin(at * 2);
            context.save();
            context.translate(800, 1530);
            context.scale(beat, beat);

            for (const [radius, color] of [
                [370, "#8a3f9c"],
                [340, "#a65cc0"],
                [300, "#b974d0"],
            ] as const) {
                circles(context, [[0, 0, radius]]);
                context.fillStyle = color;
                context.fill();
            }

            circles(context, [
                [70, -50, 104],
                [-110, 90, 40],
            ]);
            context.fillStyle = "#7a328f";
            context.fill();
            context.strokeStyle = "#e7b8f2";
            context.lineWidth = 15;
            context.lineCap = "round";
            context.beginPath();

            for (const [x, y, turn] of [
                [-170, -90, 0.4],
                [-60, 190, 1.4],
                [150, 160, 2.6],
                [-40, -200, 3.2],
            ] as const) {
                context.moveTo(x, y);
                context.bezierCurveTo(
                    x + 50 * Math.cos(turn),
                    y + 50,
                    x + 60,
                    y - 50 * Math.sin(turn),
                    x + 100,
                    y + 12
                );
            }

            context.stroke();
            context.restore();
        }),
        layer(0.7, (context, { at }) => {
            for (const [x, y, size, seed] of [
                [150, 470, 100, 1],
                [950, 300, 84, 2],
                [110, 1430, 112, 3],
                [1000, 960, 90, 4],
                [330, 1760, 96, 5],
            ] as const) {
                bean(
                    context,
                    x + 14 * Math.sin(at * 0.7 + seed),
                    y + 16 * Math.cos(at * 0.6 + seed),
                    size,
                    seed * 1.1 + 0.15 * Math.sin(at * 0.5 + seed)
                );
            }
        }),
        layer(0.85, (context, { box, at }) => {
            const all: Array<readonly [number, number, number]> = [];
            floating(box, at, { count: 26, seed: 80, speed: 34 }, (x, y, luck) => all.push([x, y, 9 + 11 * luck]));
            circles(context, all);
            context.fillStyle = "#ffe9a8";
            context.fill();
        }),
    ];
    override readonly front = [
        layer(0.6, (context, { at }) => {
            for (const [wide, color] of [
                [120, "#8a2f80"],
                [44, "#f0a0cf"],
            ] as const) {
                context.strokeStyle = color;
                context.lineWidth = wide;
                context.beginPath();

                for (let step = 0; step <= 72; step++) {
                    const turn = (step / 72) * 2 * Math.PI;
                    const wave = 1 + 0.01 * Math.sin(turn * 7 + at * 1.4);
                    const corner = (value: number) => Math.sign(value) * Math.abs(value) ** 0.5;
                    context.lineTo(
                        540 + corner(Math.cos(turn)) * 552 * wave,
                        960 + corner(Math.sin(turn)) * 980 * wave
                    );
                }

                context.closePath();
                context.stroke();
            }
        }),
    ];
}
