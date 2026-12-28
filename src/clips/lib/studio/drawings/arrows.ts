import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { CAPTION_BAND, Drawing, type DrawnFrame, type Hit } from "../drawing";
import { COLOR_NAMES, colorsOf, darker, lighter } from "../paint/colors";
import { droplet } from "../paint/figures";
import { sky } from "../paint/ground";
import { blinks, chance, jolt, mixed, spring } from "../paint/motion";
import { type } from "../paint/type";

const push = z.object({
    /** 0..1: how strong it is, and so how large its arrow. */
    size: z.number().min(0).max(1),
    text: z.string().default(""),
});
const values = z.object({
    up: push,
    down: push,
    ground: z.enum(COLOR_NAMES).default("pop"),
    /** When the push from below comes, as a share of the shot. */
    starts: z.number().min(0).max(0.9).default(0.3),
});
type Values = z.infer<typeof values>;

const MIDDLE = { x: 540, y: 620 };
const RADIUS = 142;

/** Two pushes on one small thing. The stronger one wins, and one sees it before one reads it. */
export class Arrows extends Drawing<typeof values.shape> {
    readonly id = "arrows";
    readonly title = "Two pushes on one thing";
    readonly values = values;
    protected override readonly looks = ["ground", "starts"];

    protected override texts({ up, down }: Values): string[] {
        return [up.text, down.text];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        return [{ atSec: Math.max(0, this.values.parse(raw).starts * seconds - 0.15), sound: "whoosh", loud: 1 }];
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, width } = frame;
        const colors = colorsOf(frame);
        const starts = own.starts * seconds;
        const since = at - starts;
        const won = own.up.size - own.down.size;
        const lifted = spring(since - 0.12, { hz: 1.1, damp: 0.5 });
        const rise = mixed(-(at / Math.max(0.1, starts)) * 0.5, won * 1.2, since > 0 ? lifted : 0);
        const base = colors[own.ground];
        sky(context, frame, {
            top: lighter(base, 0.12),
            foot: darker(base, 0.18),
            speed: since > 0 ? 1500 * own.up.size * Math.min(1, since * 3) : 60,
            streaks: 34,
        });
        const y = MIDDLE.y + 90 - rise * 190 + Math.sin(at * 3.1) * 16 * Math.min(1, Math.max(0, since));

        if (since > 0) {
            this.wind(context, frame, own, colors, since);
        }

        if (since > -0.12) {
            // The large one hits it from below and stays under it.
            const shot = spring(since + 0.12, { hz: 1.7, damp: 0.5 });
            const tip = mixed(frame.height + 80, y + RADIUS + 34 + Math.sin(at * 11) * 7, shot);
            this.arrow(context, {
                x: MIDDLE.x,
                y: tip,
                // It ends above the captions once it stands.
                long: Math.max(330, CAPTION_BAND.from - 30 - tip),
                wide: 520 * (0.35 + 0.65 * own.up.size),
                way: -1,
                color: colors.accent,
                size: 1,
            });
        }

        const press = mixed(0.4, 1, spring(at + 0.05, { hz: 2.4, damp: 0.4 }));
        this.arrow(context, {
            x: MIDDLE.x,
            y: y - RADIUS - 64 + Math.sin(at * 9) * 6,
            long: 90 + 190 * own.down.size,
            wide: 70 + 120 * own.down.size,
            way: 1,
            color: colors.ink,
            size: press,
        });

        if (own.down.text) {
            type(context, own.down.text, {
                // Beside the arrow: above it, the bar of an app would cover the word when the drop has risen.
                x: MIDDLE.x + 74 + 74 * own.down.size,
                y: y - RADIUS - 64 - (90 + 190 * own.down.size) * 0.62,
                size: 82,
                align: "left",
                maxWidth: 330,
                color: "#ffffff",
                edge: { color: colors.ink, width: 12 },
                letters: "plain",
            });
        }

        droplet(context, {
            x: MIDDLE.x + Math.sin(at * 2.3) * 18 * Math.min(1, Math.max(0, since)),
            y,
            radius: RADIUS,
            color: colors.ground,
            squash: since > 0 ? 0.13 * jolt(since, { hz: 2.4, damp: 0.16 }) + 0.05 : -0.03,
            face:
                since > 0.15
                    ? { mood: "happy", look: { x: Math.sin(at * 2), y: -0.7 }, shut: blinks(at, 5) }
                    : { mood: since > -0.25 ? "scared" : "bored", look: { x: 0, y: 1 } },
        });

        if (own.up.text && since > 0.14) {
            const enter = spring(since - 0.1, { hz: 2.4, damp: 0.4 });
            context.save();
            context.translate(width / 2, 1085);
            context.scale(enter, enter);
            context.rotate(-0.03);
            type(context, own.up.text, {
                x: 0,
                y: 0,
                size: 150,
                maxWidth: 690,
                color: colors.accent,
                edge: { color: colors.ink, width: 16 },
                depth: 12,
                depthColor: colors.ink,
            });
            context.restore();
        }
    }

    /** Large arrows of warm air that come from below, one after the other. */
    private wind(
        context: SKRSContext2D,
        frame: DrawnFrame,
        own: Values,
        colors: Record<string, string>,
        since: number
    ): void {
        const { height } = frame;
        const count = 6;
        const lanes = [84, 996, 112, 968, 76, 1004];

        for (let index = 0; index < count; index++) {
            const near = 0.5 + 0.35 * chance(index + 2);
            const way = height + 700;
            // They come one after the other, and none is there before the push has begun.
            const run = (since - index * 0.13) * 2100 * near * (0.5 + own.up.size);

            if (run > 0) {
                const y = height + 60 - (run % way);
                this.arrow(context, {
                    x: lanes[index] ?? 0,
                    y,
                    long: 260 * near + 90,
                    wide: 190 * near,
                    way: -1,
                    color: index % 2 === 0 ? "#ff9d42" : (colors.accent ?? ""),
                    size: 1,
                });
            }
        }
    }

    /** An arrow with a body, a white edge and a darker side. Its point stands at x, y; `way` 1 points down. */
    private arrow(
        context: SKRSContext2D,
        {
            x,
            y,
            long,
            wide,
            way,
            color,
            size,
        }: { x: number; y: number; long: number; wide: number; way: 1 | -1; color: string; size: number }
    ): void {
        context.save();
        context.translate(x, y);
        context.scale(size, size * way);
        context.lineJoin = "round";
        const shape = () => {
            context.beginPath();
            context.moveTo(0, 0);
            context.lineTo(-wide * 0.62, -wide * 0.62);
            context.lineTo(-wide * 0.27, -wide * 0.62);
            context.lineTo(-wide * 0.27, -long);
            context.lineTo(wide * 0.27, -long);
            context.lineTo(wide * 0.27, -wide * 0.62);
            context.lineTo(wide * 0.62, -wide * 0.62);
            context.closePath();
        };

        for (const [fill, line, down] of [
            ["#ffffff", 44, 0],
            [darker(color, 0.35), 20, 14],
            [color, 20, 0],
        ] as const) {
            context.save();
            context.translate(0, down * way);
            shape();
            context.lineWidth = line;
            context.strokeStyle = fill;
            context.fillStyle = fill;
            context.stroke();
            context.fill();
            context.restore();
        }

        context.restore();
    }
}
