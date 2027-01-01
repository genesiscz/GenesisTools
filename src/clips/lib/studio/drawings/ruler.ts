import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, type Hit, numberText } from "../drawing";
import { COLOR_NAMES, colorsOf, darker } from "../paint/colors";
import { droplet } from "../paint/figures";
import { rays } from "../paint/ground";
import { blinks, chance, clamp01, jolt, mixed, spring } from "../paint/motion";
import { type } from "../paint/type";

const values = z.object({
    /** How far it gets in one second. */
    way: z.number().positive(),
    unit: z.string().default("cm"),
    digits: z.number().int().min(0).max(3).default(1),
    /** How long the ruler is, in the same unit. */
    top: z.number().positive().default(2),
    ground: z.enum(COLOR_NAMES).default("accent"),
    /** When the second begins, as a share of the shot. The way takes one real second. */
    starts: z.number().min(0).max(0.9).default(0.3),
});
type Values = z.infer<typeof values>;

const RULER = { x: 110, y: 250, width: 250, height: 790 };
const RADIUS = 128;
/** When it has cheered enough and looks at its own watch, in seconds after the way, and how long it needs for that. */
const GLANCE = { after: 1.25, long: 1.1 };
/** Where it falls, between the ruler and the stopwatch. */
const LANE = 575;
/** The way takes one real second, and a viewer needs a moment to see where it ended. */
const startOf = ({ starts }: Pick<Values, "starts">, seconds: number) =>
    Math.min(starts * seconds, Math.max(0, seconds - 1.6));

/** Something slow beside a ruler and a stopwatch. The second on the watch is a real second. */
export class Ruler extends Drawing<typeof values.shape> {
    readonly id = "ruler";
    readonly title = "How far in one second";
    readonly values = values;
    protected override readonly looks = ["ground", "starts"];

    protected override texts({ way, unit, digits }: Values, language: string): string[] {
        return [`${numberText(way, language, digits)} ${unit}`];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        const starts = startOf(this.values.parse(raw), seconds);
        return [
            { atSec: starts, sound: "pop", loud: 0.4 },
            { atSec: starts + 1.05, sound: "pop", loud: 0.8 },
            ...(this.waits(seconds - starts - 1)
                ? [{ atSec: starts + 1 + GLANCE.after, sound: "pop", loud: 0.35 } as const]
                : []),
        ];
    }

    /** Is there enough left of the shot that it gets bored? */
    private waits(rest: number): boolean {
        return rest > GLANCE.after + 0.7;
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, language } = frame;
        const colors = colorsOf(frame);
        const starts = startOf(own, seconds);
        const ran = clamp01(at - starts);
        const done = at - starts - 1;
        const step = RULER.height / own.top;
        const enter = spring(at + 0.12, { hz: 2.2, damp: 0.5 });
        const from = RULER.y + 40;
        const y = from + ran * own.way * step;
        const words = (value: number) =>
            `${new Intl.NumberFormat(language, { minimumFractionDigits: own.digits, maximumFractionDigits: own.digits }).format(value)} ${own.unit}`;
        rays(context, frame, { color: colors[own.ground], y: 700, turns: 0.03 });
        // It comes nearer all the time, and with a push when the second is over: a still picture of 4 s is a slide.
        const near = 1 + 0.05 * clamp01(at / seconds) + 0.08 * spring(done, { hz: 1.5, damp: 0.6 });
        context.save();
        context.translate(LANE, y);
        context.scale(near, near);
        context.translate(-LANE, -y);
        context.save();
        context.translate(mixed(-420, 0, enter), 0);
        this.stick(context, own, from, step);
        context.restore();
        context.lineCap = "round";
        context.lineWidth = 12;
        context.strokeStyle = colors.ink;
        context.setLineDash([2, 28]);
        context.beginPath();
        context.moveTo(LANE, from);
        context.lineTo(LANE, y);
        context.stroke();
        context.setLineDash([]);
        const slow = ran > 0 && ran < 1;
        const glance = this.waits(seconds - starts - 1) ? done - GLANCE.after : -1;
        const looks = glance > 0 && glance < GLANCE.long;

        if (done > 0) {
            this.cheer(context, colors, { y, since: done });
        }

        droplet(context, {
            x: LANE + (slow ? Math.sin(at * 9) * 3 : 0),
            y,
            radius: RADIUS * mixed(0.5, 1, spring(at + 0.05, { hz: 2.6, damp: 0.38 })),
            color: colors.ground,
            squash: 0.12 * jolt(done, { hz: 3 }) - (slow ? 0.03 : 0),
            face: {
                mood: looks ? "bored" : done > 0 ? "happy" : slow ? "bored" : "calm",
                // Before it starts it looks at the watch, and in the end at what it has done.
                look: {
                    x: looks ? 0.95 : done > 0 ? -0.8 : slow ? 0 : at > 0.45 ? 0.9 : -0.6,
                    y: looks ? 0.75 : slow ? 0.8 : at > 0.45 && done <= 0 ? -0.2 : 0,
                },
                shut: blinks(at, 2) && !slow,
            },
        });
        if (glance > 0) {
            this.wrist(context, colors, { y, glance });
        }

        this.watch(context, colors, { at, ran, done });

        if (done > 0) {
            this.flag(context, colors, { y, text: words(own.way), since: done });
        }

        context.restore();
    }

    /** Paper that flies as after a race, for the smallest way that anybody ever ran. */
    private cheer(
        context: SKRSContext2D,
        colors: Record<string, string>,
        { y, since }: { y: number; since: number }
    ): void {
        const tones = [colors.pop, colors.ground, colors.ink, "#ffffff"].filter((tone) => tone !== undefined);

        for (let piece = 0; piece < 34; piece++) {
            const angle = -Math.PI * (0.12 + 0.76 * chance(piece));
            const speed = 900 + 1150 * chance(piece + 50);
            // The air holds the paper: it is fast at first and then sinks.
            const far = (1 - Math.exp(-2.6 * since)) / 2.6;
            const x = LANE + Math.cos(angle) * speed * far + Math.sin(since * 5 + piece) * 16;
            const high = y + Math.sin(angle) * speed * far + 90 * since * since;
            context.save();
            context.globalAlpha = 1 - clamp01((since - 1.5) / 0.7);
            context.translate(x, high);
            context.rotate(piece + since * (3 + 5 * chance(piece + 90)));
            context.scale(1, Math.cos(since * 7 + piece));
            context.fillStyle = tones[piece % tones.length] ?? "#ffffff";
            context.fillRect(-22, -14, 44, 28);
            context.restore();
        }
    }

    /** Its arm comes up with a watch on it. It taps on it, and the arm goes down again. */
    private wrist(
        context: SKRSContext2D,
        colors: Record<string, string>,
        { y, glance }: { y: number; glance: number }
    ): void {
        const up = spring(glance, { hz: 2.4, damp: 0.42 }) - spring(glance - GLANCE.long, { hz: 2.4, damp: 0.9 });

        if (up <= 0.02) {
            return;
        }

        const tick = Math.floor(glance * 5);
        context.save();
        context.translate(LANE + RADIUS * 0.82, y + RADIUS * 0.42);
        context.rotate(mixed(1.5, -0.32, up));
        context.lineCap = "round";

        for (const [color, line] of [
            ["#ffffff", 62],
            [colors.ground ?? "", 38],
        ] as const) {
            context.beginPath();
            context.moveTo(0, 0);
            context.lineTo(150, 0);
            context.lineWidth = line;
            context.strokeStyle = color;
            context.stroke();
        }

        context.translate(138, 0);
        context.rotate(0.32);
        context.scale(1 + 0.08 * Math.abs(Math.sin(glance * 15)), 1);

        for (const [color, radius] of [
            ["#ffffff", 74],
            [colors.ink ?? "", 62],
            ["#ffffff", 46],
        ] as const) {
            context.beginPath();
            context.arc(0, 0, radius, 0, 7);
            context.fillStyle = color;
            context.fill();
        }

        context.lineWidth = 9;
        context.strokeStyle = colors.ink ?? "";
        context.beginPath();
        context.moveTo(0, 0);
        context.lineTo(0, -30);
        context.moveTo(0, 0);
        context.lineTo(24 * Math.sin((tick / 5) * Math.PI), -24 * Math.cos((tick / 5) * Math.PI));
        context.stroke();
        context.restore();
    }

    private stick(context: SKRSContext2D, own: Values, from: number, step: number): void {
        const { x, y, width, height } = RULER;
        const wood = "#f7e3b5";
        context.fillStyle = "#00000026";
        context.beginPath();
        context.roundRect(x - 14, y + 8, width + 28, height + 108, 40);
        context.fill();
        context.fillStyle = "#ffffff";
        context.beginPath();
        context.roundRect(x - 14, y - 14, width + 28, height + 108, 40);
        context.fill();
        context.fillStyle = wood;
        context.beginPath();
        context.roundRect(x, y, width, height + 80, 28);
        context.fill();
        context.strokeStyle = darker(wood, 0.75);
        context.lineCap = "round";

        for (let tenth = 0; tenth <= own.top * 10 + 0.001; tenth++) {
            const line = from + (tenth / 10) * step;
            const long = tenth % 10 === 0 ? 130 : tenth % 5 === 0 ? 92 : 54;
            context.lineWidth = tenth % 10 === 0 ? 11 : 6;
            context.beginPath();
            context.moveTo(x + width - 6, line);
            context.lineTo(x + width - long, line);
            context.stroke();

            if (tenth % 10 === 0) {
                type(context, String(tenth / 10), { x: x + 62, y: line, size: 84, color: darker(wood, 0.75) });
            }
        }
    }

    private watch(
        context: SKRSContext2D,
        colors: Record<string, string>,
        { at, ran, done }: { at: number; ran: number; done: number }
    ): void {
        const size = spring(at - 0.4, { hz: 2.4, damp: 0.42 }) * (1 + 0.14 * jolt(done, { hz: 3, damp: 0.2 }));
        context.save();
        context.translate(872, 330);
        context.rotate(0.08 + 0.14 * jolt(done, { hz: 5, damp: 0.12 }));
        context.scale(size, size);

        for (const [color, extra] of [
            ["#ffffff", 14],
            [colors.ink ?? "", 0],
        ] as const) {
            context.fillStyle = color;
            context.beginPath();
            context.roundRect(-24 - extra, -168 - extra, 48 + 2 * extra, 70 + 2 * extra, 14);
            context.arc(0, 0, 122 + extra, 0, 7);
            context.fill();
        }

        context.beginPath();
        context.arc(0, 0, 100, 0, 7);
        context.fillStyle = "#ffffff";
        context.fill();
        context.beginPath();
        context.moveTo(0, 0);
        context.arc(0, 0, 88, -Math.PI / 2, -Math.PI / 2 + ran * 2 * Math.PI);
        context.closePath();
        context.fillStyle = colors.pop ?? "";
        context.fill();
        type(context, "1 s", { x: 0, y: 2, size: 78, color: colors.ink ?? "" });
        context.restore();
    }

    private flag(
        context: SKRSContext2D,
        colors: Record<string, string>,
        { y, text, since }: { y: number; text: string; since: number }
    ): void {
        const enter = spring(since, { hz: 2.8, damp: 0.38 });
        context.save();
        context.strokeStyle = colors.pop ?? "";
        context.lineWidth = 14;
        context.lineCap = "round";
        context.beginPath();
        context.moveTo(RULER.x + RULER.width, y);
        context.lineTo(LANE - RADIUS - 26, y);
        context.stroke();
        context.translate(650, y + 232);
        context.rotate(-0.05);
        context.scale(enter, enter);
        type(context, text, {
            x: 0,
            y: 0,
            size: 180,
            maxWidth: 480,
            color: "#ffffff",
            edge: { color: colors.ink ?? "", width: 16 },
            depth: 12,
            depthColor: colors.ink,
        });
        context.restore();
    }
}
