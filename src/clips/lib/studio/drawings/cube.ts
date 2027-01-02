import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, type Hit, numberText } from "../drawing";
import { COLOR_NAMES, colorsOf, lighter } from "../paint/colors";
import { droplet } from "../paint/figures";
import { rays } from "../paint/ground";
import { chance, clamp01, jolt, mixed, spring } from "../paint/motion";
import { type } from "../paint/type";
import { wordFor, wordFormsSchema } from "../paint/word-forms";

const values = z.object({
    /** What the number says: 100 for "100 million". */
    to: z.number(),
    /** The word after it: "million". */
    unit: wordFormsSchema.default(""),
    /** Under the number: "droplets". */
    label: z.string().default(""),
    /** The length of an edge: "1 m". */
    edge: z.string().default("1 m"),
    drops: z.number().int().min(10).max(700).default(420),
    ground: z.enum(COLOR_NAMES).default("ink"),
    lands: z.number().min(0.1).max(1).default(0.6),
});
type Values = z.infer<typeof values>;
type Point = readonly [number, number, number];

const HALF = 222;
const MIDDLE = { x: 540, y: 815 };
const CORNERS: Point[] = [-1, 1].flatMap((x) => [-1, 1].flatMap((y) => [-1, 1].map((z): Point => [x, y, z])));
const EDGES = CORNERS.flatMap((from, a) =>
    CORNERS.flatMap((to, b) =>
        a < b && from.filter((value, index) => value !== to[index]).length === 1 ? [[from, to] as const] : []
    )
);

/** The number on the way to its target, with as many places behind the point as the target has, up to three. */
export function countedTo(to: number, share: number): number {
    const places = [0, 1, 2].find((at) => Number(to.toFixed(at)) === to) ?? 3;
    return Number((to * share).toFixed(places));
}

/** How many small things float in one block of space. */
export class Cube extends Drawing<typeof values.shape> {
    readonly id = "cube";
    readonly title = "So many in one cube";
    readonly values = values;
    protected override readonly looks = ["drops", "ground", "lands"];

    protected override texts({ to, unit, label, edge }: Values, language: string): string[] {
        return [`${numberText(to, language)} ${wordFor(unit, to, language)} ${label}`, edge];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        return [{ atSec: this.values.parse(raw).lands * seconds, sound: "pop", loud: 0.7 }];
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, language } = frame;
        const colors = colorsOf(frame);
        const lands = own.lands * seconds;
        const share = clamp01((at - 0.1) / (lands - 0.1)) ** 1.5;
        const turn = 0.5 + at * 0.55;
        const grown = mixed(0.35, 1, spring(at + 0.06, { hz: 2, damp: 0.42 })) * (1 + 0.05 * jolt(at - lands));
        const flat = ([x, y, z]: Point) => {
            const [rx, rz] = [x * Math.cos(turn) - z * Math.sin(turn), x * Math.sin(turn) + z * Math.cos(turn)];
            const tilt = 0.34;
            const [ry, depth] = [y * Math.cos(tilt) - rz * Math.sin(tilt), y * Math.sin(tilt) + rz * Math.cos(tilt)];
            const near = 1100 / (1100 + depth * HALF);
            return { x: MIDDLE.x + rx * HALF * near * grown, y: MIDDLE.y + ry * HALF * near * grown, depth, near };
        };
        rays(context, frame, {
            color: own.ground === "ink" ? lighter(colors.ink, 0.07) : colors[own.ground],
            y: MIDDLE.y,
            turns: -0.03,
        });
        const lines = EDGES.map(([from, to]) => ({ a: flat(from), b: flat(to), upright: from[1] !== to[1] }));
        this.edges(
            context,
            lines.filter(({ a, b }) => a.depth + b.depth > 0),
            0.45
        );
        const shown = Math.ceil(own.drops * Math.max(0.05, share));
        const drops = Array.from({ length: shown }, (_, index) => {
            const drift = (axis: number) =>
                (chance(index + axis * 1000) * 2 - 1) * 0.9 + 0.05 * Math.sin(at * (1 + chance(index)) + index + axis);
            return { ...flat([drift(1), drift(2), drift(3)]), index };
        }).sort((a, b) => b.depth - a.depth);

        for (const { x, y, near, depth, index } of drops) {
            const radius = (index % 41 === 7 ? 30 : 8 + 7 * chance(index)) * near;
            droplet(context, {
                x,
                y,
                radius,
                edge: radius * 0.16,
                color: depth > 0.3 ? "#1f76c4" : colors.ground,
                face: radius > 24 ? { mood: "happy", look: { x: Math.sin(at + index), y: 0 } } : undefined,
            });
        }

        this.edges(
            context,
            lines.filter(({ a, b }) => a.depth + b.depth <= 0),
            1
        );
        this.edgeLabel(context, own.edge, lines);
        const punch = 1 + 0.12 * jolt(at - lands, { hz: 2.6, damp: 0.24 });
        const count = countedTo(own.to, share);
        const text = new Intl.NumberFormat(language).format(count);
        context.save();
        context.translate(MIDDLE.x, 345);
        context.scale(punch, punch);
        type(context, [text, wordFor(own.unit, count, language)].filter(Boolean).join(" "), {
            x: 0,
            y: 0,
            size: 190,
            maxWidth: 690,
            color: colors.accent,
            depth: 14,
        });
        context.restore();

        if (own.label) {
            type(context, own.label, {
                x: MIDDLE.x,
                y: 458,
                size: 74,
                maxWidth: 690,
                color: colors.paper,
                letters: "plain",
            });
        }
    }

    private edges(
        context: SKRSContext2D,
        lines: ReadonlyArray<{ a: { x: number; y: number }; b: { x: number; y: number } }>,
        strong: number
    ): void {
        context.save();
        context.lineCap = "round";
        context.strokeStyle = "#ffffff";
        context.globalAlpha = strong;
        context.lineWidth = 6 + 7 * strong;

        for (const { a, b } of lines) {
            context.beginPath();
            context.moveTo(a.x, a.y);
            context.lineTo(b.x, b.y);
            context.stroke();
        }

        context.restore();
    }

    /** Beside the upright edge that stands farthest to the left, so it never lies on the drops. */
    private edgeLabel(
        context: SKRSContext2D,
        text: string,
        lines: ReadonlyArray<{ a: { x: number; y: number }; b: { x: number; y: number }; upright: boolean }>
    ): void {
        const upright = lines.filter((line) => line.upright).sort((one, two) => one.a.x - two.a.x)[0];

        if (upright && text) {
            const { a, b } = upright;
            type(context, text, {
                x: Math.max(120, (a.x + b.x) / 2 - 74),
                y: (a.y + b.y) / 2,
                size: 66,
                color: "#ffffff",
                letters: "plain",
            });
        }
    }
}
