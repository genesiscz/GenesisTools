import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, type Hit } from "../drawing";
import { COLOR_NAMES, colorsOf } from "../paint/colors";
import { face } from "../paint/figures";
import { rays } from "../paint/ground";
import { blinks, spring } from "../paint/motion";
import { type } from "../paint/type";

const values = z.object({
    /** What is cut open: "Earth". */
    thing: z.string().default(""),
    /** From the outside to the middle. */
    layers: z
        .array(z.object({ label: z.string() }))
        .min(2)
        .max(4),
    ground: z.enum(COLOR_NAMES).default("ink"),
});
type Values = z.infer<typeof values>;

const MIDDLE = { x: 330, y: 700 };
const RADIUS = 280;
/** The labels stand right of the circle, and a long one has the room of two words. */
const LABEL = { x: 650, wide: 390 };
const TONES = ["#4aa8f0", "#ffb03a", "#ff6f61", "#ffe27a"];
/** One layer after the other, from the outside in. */
const comesAt = (index: number, count: number, seconds: number) => 0.3 + (index * Math.min(seconds * 0.6, 2.4)) / count;

/** A thing cut open, so that one sees what it is made of inside. */
export class Inside extends Drawing<typeof values.shape> {
    readonly id = "inside";
    readonly title = "A thing and its inside";
    readonly values = values;
    protected override readonly looks = ["ground"];

    protected override texts({ thing, layers }: Values): string[] {
        return [thing, ...layers.map(({ label }) => label)];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        const { layers } = this.values.parse(raw);
        return layers.map((_, index) => ({
            atSec: comesAt(index, layers.length, seconds),
            sound: "pop" as const,
            loud: 0.6,
        }));
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, width } = frame;
        const colors = colorsOf(frame);
        const count = own.layers.length;
        rays(context, frame, { color: colors[own.ground], y: MIDDLE.y });
        const enter = spring(at + 0.08, { hz: 2, damp: 0.45 });
        const ring = (index: number) => RADIUS * (1 - index / (count + 0.35));
        context.save();
        context.translate(MIDDLE.x, MIDDLE.y + Math.sin(at * 2) * 8);
        context.scale(enter, enter);
        context.beginPath();
        context.arc(0, 0, RADIUS + 16, 0, 7);
        context.fillStyle = "#ffffff";
        context.fill();

        for (let index = 0; index < count; index++) {
            context.beginPath();
            context.arc(0, 0, ring(index), 0, 7);
            context.fillStyle = TONES[index] ?? "#ffffff";
            context.fill();
        }

        face(context, 0, 0, ring(count - 1) * 0.34, {
            mood: "happy",
            look: { x: Math.sin(at * 1.6), y: -0.2 },
            shut: blinks(at, 3),
        });
        context.restore();

        for (const [index, { label }] of own.layers.entries()) {
            const since = at - comesAt(index, count, seconds);
            const pop = spring(since, { hz: 2.4, damp: 0.45 });

            if (pop <= 0) {
                continue;
            }

            // The label stands to the right, its line ends in the band of its layer.
            const band = (ring(index) + (index === count - 1 ? ring(index) * 0.45 : ring(index + 1))) / 2;
            const y = MIDDLE.y - 270 + index * (540 / Math.max(1, count - 1));
            const rise = Math.max(-0.92, Math.min(0.92, (y - MIDDLE.y) / band));
            const from = { x: MIDDLE.x + Math.sqrt(1 - rise * rise) * band, y: MIDDLE.y + rise * band };
            context.strokeStyle = "#ffffff";
            context.lineWidth = 9;
            context.lineCap = "round";
            context.beginPath();
            context.moveTo(from.x, from.y);
            context.lineTo(
                from.x + (LABEL.x - 10 - from.x) * Math.min(1, pop),
                from.y + (y - from.y) * Math.min(1, pop)
            );
            context.stroke();
            context.beginPath();
            context.arc(from.x, from.y, 15, 0, 7);
            context.fillStyle = "#ffffff";
            context.fill();
            context.save();
            context.translate(LABEL.x, y);
            context.scale(pop, pop);
            type(context, label, {
                x: 0,
                y: 0,
                size: 70,
                align: "left",
                maxWidth: LABEL.wide,
                color: TONES[index] ?? "#ffffff",
                edge: { color: "#16161d", width: 11 },
            });
            context.restore();
        }

        if (own.thing) {
            type(context, own.thing, {
                x: width / 2,
                y: 250,
                size: 130,
                maxWidth: 800,
                color: colors.accent,
                edge: { color: "#16161d", width: 15 },
                depth: 10,
                depthColor: "#16161d",
            });
        }
    }
}
