import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, ease, type Hit, numberText } from "../drawing";
import { newCanvas } from "../paint/canvas";
import { blend, colorsOf, lighter } from "../paint/colors";
import { droplet, type Mood } from "../paint/figures";
import { chance, clamp01, jolt, mixed, spring } from "../paint/motion";
import { type } from "../paint/type";
import { wordFor, wordFormsSchema } from "../paint/word-forms";

const values = z.object({
    /** How long the way takes, in hours. The clock and the sky run so far. */
    hours: z.number().positive().max(240),
    /** After the number: "hours". */
    label: wordFormsSchema,
    /** In front of it: "more than". */
    before: z.string().default(""),
    /** The hour of the day at which it starts. */
    startsAt: z.number().min(0).max(24).default(13),
    /** A cut-out cloud that it falls out of. */
    picture: z.string().nullable().default(null),
    lands: z.number().min(0.1).max(1).default(0.75),
});
type Values = z.infer<typeof values>;

/** The sky at an hour of the day: above and at the foot. */
const SKIES: ReadonlyArray<readonly [number, string, string]> = [
    [0, "#0b0a2e", "#2a2468"],
    [5, "#1c1a52", "#5b3f8c"],
    [7, "#ff9a6b", "#ffd98a"],
    [9, "#2f9bf0", "#a7dcff"],
    [16, "#2f9bf0", "#a7dcff"],
    [19, "#ff6f61", "#ffc35c"],
    [21, "#231d5c", "#7a4a96"],
    [24, "#0b0a2e", "#2a2468"],
];

function skyAt(hour: number): { top: string; foot: string; night: number } {
    const day = hour % 24;
    const next = Math.max(
        1,
        SKIES.findIndex(([from]) => from > day)
    );
    const [before, after] = [SKIES[next - 1], SKIES[next]];

    if (!before || !after) {
        return { top: "#0b0a2e", foot: "#2a2468", night: 1 };
    }

    const share = (day - before[0]) / (after[0] - before[0]);
    const night = day >= 21 || day < 5 ? 1 : day >= 18.5 ? (day - 18.5) / 2.5 : day < 7 ? 1 - (day - 5) / 2 : 0;
    return { top: blend(before[1], after[1], share), foot: blend(before[2], after[2], share), night };
}

/** A way that takes hours, in three seconds: the sun goes down, the stars come, and it still falls. */
export class Journey extends Drawing<typeof values.shape> {
    readonly id = "journey";
    readonly title = "A way that takes hours";
    readonly values = values;
    protected override readonly looks = ["startsAt", "lands"];

    protected override texts({ hours, label, before }: Values, language: string): string[] {
        return [`${before} ${numberText(hours, language, 0)} ${wordFor(label, hours, language)}`];
    }

    override pictures(raw: unknown): string[] {
        const { picture } = this.values.parse(raw);
        return picture ? [picture] : [];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        return [
            { atSec: 0.1, sound: "whoosh", loud: 0.4 },
            { atSec: this.values.parse(raw).lands * seconds, sound: "pop", loud: 0.6 },
        ];
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, width, height, language } = frame;
        const colors = colorsOf(frame);
        const lands = own.lands * seconds;
        const share = clamp01(at / lands);
        const passed = ease(at, 0.12, lands) * own.hours;
        const hour = own.startsAt + passed;
        const { top, foot, night } = skyAt(hour);
        const down = context.createLinearGradient(0, 0, 0, height);
        down.addColorStop(0, top);
        down.addColorStop(1, foot);
        context.fillStyle = down;
        context.fillRect(0, 0, width, height);
        this.stars(context, frame, night);
        this.lights(context, frame, hour);
        this.passing(context, frame, own, share, night);
        this.land(context, frame, { share, night });
        const mood: Mood = share < 0.18 ? "happy" : share < 0.5 ? "calm" : "bored";
        const asleep = share > 0.72;
        const y = mixed(530, 715, share) + Math.sin(at * 2.4) * 12;
        const x = width / 2 + Math.sin(at * 1.7) * 46;
        droplet(context, {
            x,
            y,
            radius: 150,
            color: colors.ground,
            squash: 0.02 * Math.sin(at * 5),
            face: { mood, look: { x: Math.sin(at * 2), y: 0.6 }, shut: asleep },
        });

        if (asleep) {
            this.snore(context, x + 130, y - 130, at);
        }

        this.clock(context, colors, { hour, at, done: at - lands });
        const count = Math.floor(passed + 0.001);
        const text = new Intl.NumberFormat(language, { maximumFractionDigits: 0 }).format(count);
        const punch = 1 + 0.12 * jolt(at - lands, { hz: 2.6, damp: 0.24 });
        context.save();
        context.translate(width / 2, 1082);
        context.scale(punch, punch);

        // "More than" is only true for the last number.
        if (own.before && at > lands) {
            const enter = spring(at - lands, { hz: 2.6, damp: 0.42 });
            context.save();
            context.translate(0, -112);
            context.scale(enter, enter);
            type(context, own.before, {
                x: 0,
                y: 0,
                size: 72,
                maxWidth: 620,
                color: "#ffffff",
                letters: "plain",
                edge: { color: colors.ink, width: 10 },
            });
            context.restore();
        }

        type(context, `${text} ${wordFor(own.label, count, language)}`, {
            x: 0,
            y: 0,
            size: 176,
            maxWidth: 690,
            color: colors.accent,
            edge: { color: colors.ink, width: 16 },
            depth: 14,
            depthColor: colors.ink,
        });
        context.restore();
    }

    private stars(context: SKRSContext2D, { width, at }: DrawnFrame, night: number): void {
        context.fillStyle = "#ffffff";

        for (let star = 0; star < 90 && night > 0; star++) {
            context.globalAlpha = night * (0.45 + 0.55 * Math.abs(Math.sin(at * (1 + chance(star) * 3) + star)));
            context.beginPath();
            context.arc(chance(star + 1) * width, chance(star + 200) * 1300, 2 + 5 * chance(star + 400) ** 3, 0, 7);
            context.fill();
        }

        context.globalAlpha = 1;
    }

    /** The sun goes down on the right, the moon comes up on the left. */
    private lights(context: SKRSContext2D, { width }: DrawnFrame, hour: number): void {
        const place = (rise: number, long: number) => {
            const share = ((((hour - rise) % 24) + 24) % 24) / long;
            return share <= 1.12
                ? { x: mixed(-60, width + 60, share), y: 1250 - Math.sin(Math.min(1, share) * Math.PI) * 950 }
                : null;
        };
        const sun = place(6, 14);
        const moon = place(20, 11);

        if (sun) {
            for (const [radius, color] of [
                [210, "#fff3c433"],
                [160, "#fff3c455"],
                [112, "#ffe27a"],
            ] as const) {
                context.beginPath();
                context.arc(sun.x, sun.y, radius, 0, 7);
                context.fillStyle = color;
                context.fill();
            }
        }

        if (moon) {
            // Cut out on its own canvas, so that no patch of sky shows in the bite.
            const canvas = newCanvas(240, 240);
            const inner = canvas.getContext("2d");
            inner.beginPath();
            inner.arc(120, 120, 92, 0, 7);
            inner.fillStyle = "#fff6d6";
            inner.fill();
            inner.globalCompositeOperation = "destination-out";
            inner.beginPath();
            inner.arc(162, 92, 78, 0, 7);
            inner.fill();
            context.drawImage(canvas, moon.x - 120, moon.y - 120);
        }
    }

    /** The cloud that it came from stays above, and smaller ones pass upwards: so one sees that it falls. */
    private passing(context: SKRSContext2D, frame: DrawnFrame, own: Values, share: number, night: number): void {
        if (!own.picture) {
            return;
        }

        const picture = frame.picture(own.picture);
        const shape = picture.height / picture.width;
        const cloud = (x: number, y: number, wide: number, alpha: number) => {
            context.globalAlpha = alpha * (1 - 0.55 * night);
            context.drawImage(picture, x - wide / 2, y - (wide * shape) / 2, wide, wide * shape);
            context.globalAlpha = 1;
        };
        cloud(frame.width / 2, mixed(270, -520, share ** 0.8), 1050, 1);

        for (let index = 0; index < 4; index++) {
            const near = 0.4 + 0.6 * chance(index + 3);
            const way = 2700;
            const y = 2300 - ((index * 610 + share * 1900 * near) % way);
            cloud(index % 2 === 0 ? 130 : 960, y, 520 * near, 0.8);
        }
    }

    /** Hills that come up in the end, with a small house where the light is on. */
    private land(
        context: SKRSContext2D,
        { width, height }: DrawnFrame,
        { share, night }: { share: number; night: number }
    ): void {
        const rise = mixed(520, 0, ease(share, 0.25, 1));

        for (const [color, y, tall, wave] of [
            ["#3f9d6a", 1530, 70, 1.3],
            ["#2c7f55", 1640, 90, 2.1],
        ] as const) {
            context.beginPath();
            context.moveTo(0, height);

            for (let x = 0; x <= width; x += 20) {
                context.lineTo(x, y + rise + Math.sin((x / width) * Math.PI * wave + wave) * tall);
            }

            context.lineTo(width, height);
            context.closePath();
            context.fillStyle = blend(color, "#141238", night * 0.72);
            context.fill();
        }

        context.save();
        context.translate(815, 1600 + rise);
        context.fillStyle = blend("#f4efe4", "#3b3570", night * 0.75);
        context.fillRect(-60, -70, 120, 90);
        context.beginPath();
        context.moveTo(-82, -66);
        context.lineTo(0, -138);
        context.lineTo(82, -66);
        context.closePath();
        context.fillStyle = blend("#e2574c", "#241c4d", night * 0.6);
        context.fill();
        context.fillStyle = night > 0.4 ? "#ffd95a" : "#8fc7ea";
        context.fillRect(-26, -48, 46, 40);
        context.restore();
    }

    private snore(context: SKRSContext2D, x: number, y: number, at: number): void {
        for (let index = 0; index < 3; index++) {
            const run = (at * 0.8 + index / 3) % 1;
            context.globalAlpha = Math.sin(run * Math.PI);
            type(context, "z", {
                x: x + run * 90 + Math.sin(run * 7) * 14,
                y: y - run * 170,
                size: 60 + 60 * run,
                color: "#ffffff",
            });
        }

        context.globalAlpha = 1;
    }

    private clock(
        context: SKRSContext2D,
        colors: Record<string, string>,
        { hour, at, done }: { hour: number; at: number; done: number }
    ): void {
        const size = spring(at + 0.1, { hz: 2.4, damp: 0.42 }) * (1 + 0.14 * jolt(done, { hz: 3, damp: 0.2 }));
        context.save();
        context.translate(218, 400);
        context.rotate(-0.08 + 0.12 * jolt(done, { hz: 5, damp: 0.12 }));
        context.scale(size, size);

        for (const [radius, color] of [
            [152, "#ffffff"],
            [138, colors.ink ?? ""],
            [112, "#ffffff"],
        ] as const) {
            context.beginPath();
            context.arc(0, 0, radius, 0, 7);
            context.fillStyle = color;
            context.fill();
        }

        context.lineCap = "round";
        context.strokeStyle = colors.ink ?? "";
        const hand = (turns: number, long: number, wide: number, color: string) => {
            context.beginPath();
            context.moveTo(0, 0);
            context.lineTo(Math.sin(turns * 2 * Math.PI) * long, -Math.cos(turns * 2 * Math.PI) * long);
            context.lineWidth = wide;
            context.strokeStyle = color;
            context.stroke();
        };

        for (let mark = 0; mark < 12; mark++) {
            const angle = (mark / 12) * 2 * Math.PI;
            context.beginPath();
            context.arc(Math.sin(angle) * 92, -Math.cos(angle) * 92, mark % 3 === 0 ? 8 : 4, 0, 7);
            context.fillStyle = lighter(colors.ink ?? "", 0.3);
            context.fill();
        }

        hand(hour / 12, 54, 17, colors.ink ?? "");
        hand(hour, 80, 11, colors.pop ?? "");
        context.restore();
    }
}
