import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, type Hit } from "../drawing";
import { COLOR_NAMES, colorsOf, lighter } from "../paint/colors";
import { elephant, face, onlooker } from "../paint/figures";
import { rays } from "../paint/ground";
import { falling, jolt, mixed, spring } from "../paint/motion";
import { stickerOf } from "../paint/sticker";
import { measured, type } from "../paint/type";

const values = z.object({
    /** The last large words: "Look up." */
    title: z.string(),
    /** "Sources". */
    label: z.string(),
    picture: z.string().nullable().default(null),
    faceAt: z
        .object({ x: z.number(), y: z.number(), size: z.number() })
        .nullable()
        .default({ x: 0.55, y: 0.6, size: 0.1 }),
    /** How many elephants still sit on it. */
    riders: z.number().int().min(0).max(3).default(0),
    ground: z.enum(COLOR_NAMES).default("ground"),
});
type Values = z.infer<typeof values>;

const CARRIER_WIDTH = 820;
const TITLE_EDGE = 18;
/** What stays free between the title and the side of the picture. */
const SIDE = 24;
const FALL_SEC = 0.4;
/** One more elephant falls when everybody has read the sources. */
const lateAt = (seconds: number) => Math.max(1.5, seconds * 0.62);

/** The last picture: what the viewer shall do now, and where it is written. */
export class SourceLine extends Drawing<typeof values.shape> {
    readonly id = "source-line";
    readonly title = "Last words with the sources";
    readonly values = values;
    protected override readonly looks = ["faceAt", "riders", "ground"];
    private readonly riders = new Map<string, Canvas>();

    override pictures(raw: unknown): string[] {
        const { picture } = this.values.parse(raw);
        return picture ? [picture] : [];
    }

    override namesSources(): boolean {
        return true;
    }

    protected override texts({ title }: Values): string[] {
        return [title];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        const { riders } = this.values.parse(raw);
        return [
            { atSec: 0.1, sound: "pop", loud: 0.7 },
            ...(riders > 0 ? [{ atSec: lateAt(seconds), sound: "thud", loud: 0.9 } as const] : []),
        ];
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, width } = frame;
        const colors = colorsOf(frame);
        rays(context, frame, { color: colors[own.ground], y: 430, turns: 0.03 });

        if (own.picture) {
            this.carrier(context, frame, own, colors);
        }

        const letters = { size: 220, maxWidth: 860 };
        const wide = measured(context, own.title, letters).width + 2 * TITLE_EDGE;
        // The spring goes a third past its place, and a wide title would leave the picture at both sides.
        const enter = Math.min(spring(at - 0.04, { hz: 2.5, damp: 0.36 }), (width - 2 * SIDE) / wide);
        context.save();
        context.translate(width / 2, 795);
        context.scale(enter, enter);
        context.rotate(-0.03);
        type(context, own.title, {
            x: 0,
            y: 0,
            ...letters,
            color: colors.accent,
            edge: { color: colors.ink, width: TITLE_EDGE },
            depth: 18,
            depthColor: colors.ink,
        });
        context.restore();
        this.sources(context, own.label, frame.sources, colors, { x: width / 2, y: 918, at: at - 0.45 });

        // A scene has people of its own.
        if (!frame.bare) {
            onlooker(context, 215, 1905 + 6 * Math.sin(at * 5), 345, {
                shirt: colors.pop,
                mood: "happy",
                lean: 0.05 * Math.sin(at * 2.6),
                shut: false,
            });
        }
    }

    private carrier(context: SKRSContext2D, frame: DrawnFrame, own: Values, colors: Record<string, string>): void {
        const { at } = frame;
        const { canvas, margin } = stickerOf(frame.picture(own.picture ?? ""), {
            width: CARRIER_WIDTH,
            edge: 14,
            shadow: 22,
        });
        const x = frame.width / 2 + Math.sin(at * 1.2) * 26;
        const hit = at - lateAt(frame.seconds);
        const y =
            mixed(-420, 425, spring(at + 0.22, { hz: 1.5, damp: 0.5 })) +
            Math.sin(at * 2.3) * 14 +
            46 * jolt(hit, { hz: 2.3, damp: 0.2 });
        context.save();
        context.translate(x, y);
        context.rotate(0.025 * Math.sin(at * 1.6));
        const late = falling(hit + FALL_SEC, FALL_SEC, 0.12) * 1100;
        const seats: Array<readonly [number, number, number]> = [
            [-78, -198, 0],
            [250, 6, 1],
            [-300, 52, 2],
        ];
        const riders = [
            ...seats.slice(0, own.riders),
            ...(own.riders > 0 && hit > -FALL_SEC ? [[246, -122 - late, 3] as const] : []),
        ];

        for (const [seatX, seatY, index] of riders) {
            const color = index === 1 ? "#8fa3b8" : lighter(colors.pop ?? "", index * 0.15);
            const plain = this.riders.get(color) ?? elephant(color);
            this.riders.set(color, plain);
            const sticker = stickerOf(plain, { width: 230, edge: 8 }).canvas;
            const hop = index === 3 || (index === 1 && hit > -0.1) ? 0 : Math.abs(Math.sin(at * 4 + index * 1.3)) * 16;
            context.save();
            context.translate(seatX, seatY - hop);
            context.scale(index === 1 ? -1 : 1, 1 + 0.05 * Math.sin(at * 8 + index * 2.6));
            context.drawImage(sticker, -sticker.width / 2, -sticker.height + 28);
            context.restore();
        }

        context.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);

        if (own.faceAt) {
            const wink = at % 2.4 > 1.5 && at % 2.4 < 1.8;
            face(
                context,
                margin - canvas.width / 2 + own.faceAt.x * CARRIER_WIDTH,
                margin - canvas.height / 2 + own.faceAt.y * (canvas.height - 2 * margin),
                own.faceAt.size * CARRIER_WIDTH,
                hit > 0 && hit < 0.55
                    ? { mood: "scared", look: { x: 0, y: -1 } }
                    : { mood: "happy", look: { x: -0.3, y: 0.7 }, shut: wink }
            );
        }

        context.restore();
    }

    /** A paper label that is stuck on, with the pages of the video on their own lines. */
    private sources(
        context: SKRSContext2D,
        label: string,
        lines: readonly string[],
        colors: Record<string, string>,
        { x, y, at }: { x: number; y: number; at: number }
    ): void {
        if (at <= 0 || lines.length === 0) {
            return;
        }

        const size = 44;
        const widest = Math.max(
            ...lines.map((line) => measured(context, line, { size, letters: "plain", maxWidth: 600 }).width)
        );
        const [wide, tall] = [Math.max(widest, 240) + 90, 92 + lines.length * 58];
        const enter = spring(at, { hz: 2.4, damp: 0.45 });
        context.save();
        context.translate(x, y + tall / 2);
        context.rotate(mixed(0.3, 0.025, enter) + 0.02 * jolt(at, { hz: 2 }));
        context.scale(enter, enter);
        context.fillStyle = "#00000030";
        context.beginPath();
        context.roundRect(-wide / 2, -tall / 2 + 14, wide, tall, 26);
        context.fill();
        context.fillStyle = "#ffffff";
        context.beginPath();
        context.roundRect(-wide / 2, -tall / 2, wide, tall, 26);
        context.fill();
        type(context, label, { x: 0, y: -tall / 2 + 44, size: 34, color: colors.ground ?? "", letters: "plain" });

        for (const [index, line] of lines.entries()) {
            type(context, line, {
                x: 0,
                y: -tall / 2 + 98 + index * 58,
                size,
                maxWidth: 600,
                color: colors.ink ?? "",
                letters: "plain",
            });
        }

        context.restore();
    }
}
