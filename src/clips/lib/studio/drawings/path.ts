import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, ease, type Hit } from "../drawing";
import { COLOR_NAMES, colorsOf } from "../paint/colors";
import { droplet } from "../paint/figures";
import { rays } from "../paint/ground";
import { bubble, ICONS } from "../paint/icons";
import { blinks, jolt, mixed, spring } from "../paint/motion";
import { type } from "../paint/type";

const values = z.object({
    /** Where it starts, what it passes, where it ends. */
    stops: z
        .array(z.object({ icon: z.enum(ICONS), label: z.string().default("") }))
        .min(2)
        .max(4),
    ground: z.enum(COLOR_NAMES).default("ground"),
});
type Values = z.infer<typeof values>;

const ROWS: Readonly<Record<number, readonly number[]>> = {
    2: [340, 960],
    3: [300, 650, 1000],
    4: [260, 520, 780, 1040],
};
const placeOf = (index: number, count: number) => ({ x: index % 2 === 0 ? 235 : 755, y: ROWS[count]?.[index] ?? 650 });
/** The traveller reaches the last stop a little before the end, so that the whole way can be read. */
const arrivesAt = (index: number, count: number, seconds: number) =>
    0.25 + (index / (count - 1)) * Math.max(0.8, seconds * 0.72 - 0.25);

/** Something goes from one place over others to the last one. */
export class Path extends Drawing<typeof values.shape> {
    readonly id = "path";
    readonly title = "A way from place to place";
    readonly values = values;
    protected override readonly looks = ["ground"];

    protected override texts({ stops }: Values): string[] {
        return stops.map(({ label }) => label);
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        const { stops } = this.values.parse(raw);
        return stops.map((_, index) => ({
            atSec: arrivesAt(index, stops.length, seconds),
            sound: "pop" as const,
            loud: 0.6,
        }));
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds } = frame;
        const colors = colorsOf(frame);
        const count = own.stops.length;
        const radius = count === 4 ? 100 : 125;
        rays(context, frame, { color: colors[own.ground], y: 650 });
        const leg = (index: number) => {
            const from = placeOf(index, count);
            const to = placeOf(index + 1, count);
            const bend = { x: to.x, y: from.y };
            return (share: number) => ({
                x: mixed(mixed(from.x, bend.x, share), mixed(bend.x, to.x, share), share),
                y: mixed(mixed(from.y, bend.y, share), mixed(bend.y, to.y, share), share),
            });
        };
        let traveller = placeOf(0, count);

        for (let index = 0; index < count - 1; index++) {
            const way = leg(index);
            const share = ease(at, arrivesAt(index, count, seconds), arrivesAt(index + 1, count, seconds));

            // Dots: white ahead of the traveller, yellow where he has been.
            for (let dot = 1; dot < 14; dot++) {
                const { x, y } = way(dot / 14);
                context.beginPath();
                context.arc(x, y, dot / 14 <= share ? 17 : 11, 0, 7);
                context.fillStyle = dot / 14 <= share ? colors.accent : "#ffffffaa";
                context.fill();
            }

            if (share > 0) {
                traveller = way(share);
            }
        }

        for (const [index, { icon, label }] of own.stops.entries()) {
            const place = placeOf(index, count);
            const hit = at - arrivesAt(index, count, seconds);
            const enter = spring(at - index * 0.08 + 0.1, { hz: 2.2, damp: 0.42 });
            const size = radius * enter * (1 + 0.16 * jolt(hit, { hz: 2.6, damp: 0.24 }));
            bubble(context, icon, { x: place.x, y: place.y, radius: size, at, lit: hit >= 0 ? 1 : 0.55 });

            if (label) {
                type(context, label, {
                    x: place.x,
                    y: place.y + radius + 52,
                    size: 68,
                    maxWidth: 360,
                    color: hit >= 0 ? colors.accent : "#ffffff",
                    edge: { color: "#16161d", width: 11 },
                });
            }
        }

        // He goes in front of the places, small beside them.
        const last = at > arrivesAt(count - 1, count, seconds);
        droplet(context, {
            x: traveller.x + (traveller.x < 500 ? radius : -radius) * 0.85,
            y: traveller.y - radius * 0.55 + Math.sin(at * 6) * 8,
            radius: 52,
            color: colors.pop,
            face: { mood: last ? "happy" : "calm", look: { x: 0, y: 1 }, shut: blinks(at, 2) },
        });
    }
}
