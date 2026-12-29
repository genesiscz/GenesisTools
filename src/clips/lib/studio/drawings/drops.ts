import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { CAPTION_BAND, Drawing, type DrawnFrame, ease, type Hit } from "../drawing";
import { COLOR_NAMES, colorsOf, lighter } from "../paint/colors";
import { droplet, face, type Mood } from "../paint/figures";
import { rays } from "../paint/ground";
import { blinks, chance, mixed, shaken, spring } from "../paint/motion";

const values = z.object({
    count: z.number().int().min(10).max(400).default(170),
    ground: z.enum(COLOR_NAMES).default("ink"),
    /** When it breaks, as a share of the shot. */
    breaks: z.number().min(0.05).max(0.9).default(0.42),
});
type Values = z.infer<typeof values>;

const LUMP = { x: 540, y: 610, radius: 330 };

/** One large lump that breaks into very many small ones, and they stay up. */
export class Drops extends Drawing<typeof values.shape> {
    readonly id = "drops";
    readonly title = "A lump breaks into drops";
    readonly values = values;
    protected override readonly looks = ["count", "ground", "breaks"];

    override sounds(raw: unknown, seconds: number): Hit[] {
        return [{ atSec: this.values.parse(raw).breaks * seconds, sound: "burst", loud: 0.9 }];
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds } = frame;
        const colors = colorsOf(frame);
        const breaks = own.breaks * seconds;
        const shake = shaken(at, [{ at: breaks, power: 40 }]);
        rays(context, frame, {
            color: own.ground === "ink" ? lighter(colors.ink, 0.07) : colors[own.ground],
            y: LUMP.y,
            turns: 0.04,
        });
        context.save();
        context.translate(shake.x, shake.y);

        if (at < breaks) {
            this.lump(context, colors.ground, at, breaks);
        } else {
            this.many(context, own, colors, at - breaks);
        }

        context.restore();
    }

    /** It swells, shakes, and looks as if it knew what comes. */
    private lump(context: SKRSContext2D, color: string, at: number, breaks: number): void {
        const near = ease(at, breaks * 0.45, breaks);
        const size = LUMP.radius * mixed(0.6, 1, spring(at + 0.12, { hz: 2.4, damp: 0.35 })) * (1 + 0.1 * near);
        const outline = (extra: number) => {
            context.beginPath();

            for (let step = 0; step <= 120; step++) {
                const angle = (step / 120) * 2 * Math.PI;
                const wave =
                    0.035 * Math.sin(angle * 3 + at * 7) +
                    0.025 * Math.sin(angle * 5 - at * 9) +
                    0.03 * near * Math.sin(angle * 11 + at * 60);
                const reach = size * (1 + wave) + extra;
                context.lineTo(LUMP.x + Math.cos(angle) * reach, LUMP.y + Math.sin(angle) * reach);
            }

            context.closePath();
        };
        outline(18);
        context.fillStyle = "#ffffff";
        context.fill();
        const body = context.createRadialGradient(
            LUMP.x - size * 0.35,
            LUMP.y - size * 0.45,
            size * 0.1,
            LUMP.x,
            LUMP.y,
            size * 1.1
        );
        body.addColorStop(0, lighter(color, 0.6));
        body.addColorStop(0.5, color);
        body.addColorStop(1, "#0f5fb0");
        outline(0);
        context.fillStyle = body;
        context.fill();
        context.beginPath();
        context.ellipse(LUMP.x - size * 0.46, LUMP.y - size * 0.55, size * 0.2, size * 0.1, -0.7, 0, 7);
        context.fillStyle = "#ffffffd9";
        context.fill();
        face(context, LUMP.x, LUMP.y, size * 0.36, {
            mood: near > 0.15 ? "scared" : "calm",
            look: { x: 0, y: near > 0.15 ? 0.2 : 0 },
        });
    }

    private many(context: SKRSContext2D, own: Values, colors: Record<string, string>, since: number): void {
        const drops = Array.from({ length: own.count }, (_, index) => {
            // The angle of a sunflower spreads them evenly, whatever their number is.
            const angle = index * 2.39996;
            const far = Math.sqrt((index + 0.6) / own.count) * 1130;
            const size = chance(index + 900) < 0.065 ? 72 : 15 + 30 * chance(index) ** 2;
            const start = LUMP.radius * 0.8 * Math.sqrt(chance(index + 600));
            return { angle, start, far: far * (0.92 + 0.16 * chance(index + 300)), size, index };
        }).sort((a, b) => a.size - b.size);
        const out = spring(since + 0.02, { hz: 1.15, damp: 0.62 });

        for (const { angle, start, far, size, index } of drops) {
            const bob = Math.sin(since * (1.6 + chance(index)) + index) * 13;
            const x = LUMP.x + Math.cos(angle) * mixed(start, far * 0.62, out);
            const y = LUMP.y + Math.sin(angle) * mixed(start, far, out) + bob * Math.min(1, since * 2);
            const moods: Mood[] = ["happy", "calm"];

            // The captions keep their place. The drops go around it.
            if (y > CAPTION_BAND.from - size && y < CAPTION_BAND.to + size && Math.abs(x - LUMP.x) < 440) {
                continue;
            }

            droplet(context, {
                x,
                y,
                radius: size * Math.min(1, 0.4 + since * 4),
                color: index % 5 === 0 ? lighter(colors.ground ?? "", 0.3) : (colors.ground ?? ""),
                squash: 0.16 * Math.exp(-since * 4) * Math.sin(since * 22 + index),
                face:
                    size > 60
                        ? {
                              mood: since < 0.35 ? "scared" : (moods[index % 2] ?? "calm"),
                              look: { x: Math.sin(since * 1.4 + index), y: Math.cos(since + index) * 0.6 },
                              shut: blinks(since, index),
                          }
                        : undefined,
            });
        }

        if (since < 0.22) {
            context.globalAlpha = 1 - since / 0.22;
            context.beginPath();
            context.arc(LUMP.x, LUMP.y, 340 + since * 2600, 0, 7);
            context.lineWidth = 46 * (1 - since / 0.22);
            context.strokeStyle = "#ffffff";
            context.stroke();
            context.globalAlpha = 1;
        }
    }
}
