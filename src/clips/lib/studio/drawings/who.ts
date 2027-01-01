import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, type Hit } from "../drawing";
import { COLOR_NAMES, colorsOf } from "../paint/colors";
import { rays } from "../paint/ground";
import { bubble, ICONS } from "../paint/icons";
import { clamp01, jolt, spring } from "../paint/motion";
import { type } from "../paint/type";

const values = z.object({
    items: z
        .array(
            z.object({
                icon: z.enum(ICONS),
                label: z.string().default(""),
                /** When the voice names it, as a share of the shot. Without it they light up one after the other. */
                namedAt: z.number().min(0).max(0.95).nullable().default(null),
            })
        )
        .min(2)
        .max(4),
    ground: z.enum(COLOR_NAMES).default("ink"),
});
type Values = z.infer<typeof values>;

const SPOTS: Readonly<Record<number, ReadonlyArray<readonly [number, number]>>> = {
    2: [
        [290, 620],
        [790, 620],
    ],
    3: [
        [290, 420],
        [790, 420],
        [540, 850],
    ],
    4: [
        [290, 420],
        [790, 420],
        [290, 850],
        [790, 850],
    ],
};
const lightsAt = (own: Values, index: number, seconds: number) =>
    (own.items[index]?.namedAt ?? 0.08 + (index / own.items.length) * 0.7) * seconds;

/** Two to four things side by side. Each one wakes when the voice names it. */
export class Who extends Drawing<typeof values.shape> {
    readonly id = "who";
    readonly title = "Who is who";
    readonly values = values;
    protected override readonly looks = ["ground"];

    protected override texts({ items }: Values): string[] {
        return items.map(({ label }) => label);
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        const own = this.values.parse(raw);
        return own.items.map((_, index) => ({
            atSec: lightsAt(own, index, seconds),
            sound: "pop" as const,
            loud: 0.6,
        }));
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds } = frame;
        const colors = colorsOf(frame);
        const count = own.items.length;
        const radius = count === 2 ? 190 : 165;
        rays(context, frame, { color: colors[own.ground], y: 640 });

        for (const [index, { icon, label }] of own.items.entries()) {
            const [x, y] = SPOTS[count]?.[index] ?? [540, 620];
            const since = at - lightsAt(own, index, seconds);
            const lit = clamp01(since / 0.2);
            const enter = spring(at - index * 0.07 + 0.1, { hz: 2.2, damp: 0.45 });
            const hop = jolt(since, { hz: 2.4, damp: 0.22 });
            const size = radius * enter * (0.9 + 0.1 * lit + 0.14 * hop);

            if (lit > 0) {
                context.beginPath();
                context.arc(x, y - 40 * hop, size * (1.2 + 0.03 * Math.sin(at * 6)), 0, 7);
                context.fillStyle = `${colors.accent}aa`;
                context.fill();
            }

            bubble(context, icon, { x, y: y - 40 * hop, radius: size, at, lit, mood: since < 0 ? "bored" : "happy" });

            if (label) {
                type(context, label, {
                    x,
                    y: y + radius + 58,
                    size: 74,
                    maxWidth: 420,
                    color: lit > 0.5 ? colors.accent : "#ffffff",
                    edge: { color: "#16161d", width: 11 },
                });
            }
        }
    }
}
