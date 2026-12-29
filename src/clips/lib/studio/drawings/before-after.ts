import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, ease, type Hit } from "../drawing";
import { COLOR_NAMES, colorsOf, darker } from "../paint/colors";
import { rays } from "../paint/ground";
import { bubble, ICONS } from "../paint/icons";
import { chance, mixed, spring } from "../paint/motion";
import { type } from "../paint/type";

const state = z.object({
    icon: z.enum(ICONS),
    label: z.string().default(""),
    /** 0..1: how large it is. */
    size: z.number().min(0.2).max(1).default(0.7),
});
const values = z.object({
    before: state,
    after: state,
    ground: z.enum(COLOR_NAMES).default("ground"),
    /** When the slider goes over, as a share of the shot. */
    slides: z.number().min(0.1).max(0.8).default(0.35),
});
type Values = z.infer<typeof values>;

const SLIDE_SEC = 0.9;

/** Two states of one thing. A slider goes over the first and leaves the second behind it. */
export class BeforeAfter extends Drawing<typeof values.shape> {
    readonly id = "before-after";
    readonly title = "Before and after";
    readonly values = values;
    protected override readonly looks = ["ground", "slides"];

    protected override texts({ before, after }: Values): string[] {
        return [before.label, after.label];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        return [{ atSec: this.values.parse(raw).slides * seconds, sound: "whoosh", loud: 0.9 }];
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, width, height } = frame;
        const colors = colorsOf(frame);
        const share = ease(at, own.slides * seconds, own.slides * seconds + SLIDE_SEC);
        const edge = mixed(width + 40, -40, share);
        const side = (which: z.infer<typeof state>, color: string, live: number) => {
            rays(context, frame, { color, y: 640 });
            const enter = spring(live, { hz: 2.2, damp: 0.42 });
            const radius = 340 * which.size * enter;
            bubble(context, which.icon, {
                x: width / 2,
                y: 650 + Math.sin(at * 2.2) * 14,
                radius,
                at,
            });

            for (let spark = 0; spark < 9; spark++) {
                const turn = (spark / 9) * 2 * Math.PI + at * 0.5;
                const far = radius * 1.25 + 30 * chance(spark);
                context.beginPath();
                context.arc(
                    width / 2 + Math.cos(turn) * far,
                    650 + Math.sin(turn) * far,
                    8 + 9 * chance(spark + 5),
                    0,
                    7
                );
                context.fillStyle = "#ffffffcc";
                context.fill();
            }

            if (which.label) {
                type(context, which.label, {
                    x: width / 2,
                    y: 1085,
                    size: 130,
                    maxWidth: 800,
                    color: colors.accent,
                    edge: { color: "#16161d", width: 15 },
                    depth: 10,
                    depthColor: "#16161d",
                });
            }
        };
        side(own.before, colors[own.ground], at + 0.1);

        if (share > 0) {
            context.save();
            context.beginPath();
            context.rect(edge, 0, width - edge + 40, height);
            context.clip();
            side(own.after, darker(colors.pop, 0.18), at - own.slides * seconds);
            context.restore();
        }

        this.slider(context, Math.max(62, Math.min(width - 62, edge)), height, colors.ink);
    }

    /** The bar with its knob. It waits at the right edge and stays at the left one. */
    private slider(context: SKRSContext2D, x: number, height: number, ink: string): void {
        context.fillStyle = "#ffffff";
        context.fillRect(x - 8, 0, 16, height);
        context.beginPath();
        context.arc(x, 650, 56, 0, 7);
        context.fill();
        context.strokeStyle = ink;
        context.lineWidth = 12;
        context.lineCap = "round";
        context.lineJoin = "round";

        for (const way of [-1, 1]) {
            context.beginPath();
            context.moveTo(x + way * 14, 628);
            context.lineTo(x + way * 36, 650);
            context.lineTo(x + way * 14, 672);
            context.stroke();
        }
    }
}
