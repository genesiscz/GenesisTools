import type { SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, ease, type Hit, numberText } from "../drawing";
import { COLOR_NAMES, colorsOf, darker, lighter } from "../paint/colors";
import { face, type Mood } from "../paint/figures";
import { photo, rays, sky } from "../paint/ground";
import { blinks, chance, clamp01, falling, jolt, mixed, shaken, spring } from "../paint/motion";
import { stickerOf } from "../paint/sticker";
import { type } from "../paint/type";

const values = z.object({
    to: z.number(),
    from: z.number().default(0),
    digits: z.number().int().min(0).max(3).default(0),
    unit: z.string().default(""),
    /** A cut-out picture that carries the weight. Null: the rope comes from above. */
    picture: z.string().nullable().default(null),
    /** Where the face of the picture stands, 0..1 of it, and how large an eye is. Null: no face. */
    faceAt: z
        .object({ x: z.number(), y: z.number(), size: z.number() })
        .nullable()
        .default({ x: 0.55, y: 0.6, size: 0.1 }),
    /** "heavy" pulls its carrier down while it counts; "light" floats along; "asks" wonders why it does not fall. */
    mood: z.enum(["heavy", "light", "asks"]).default("heavy"),
    /** A real picture as the ground. Null: the color. */
    backdrop: z.string().nullable().default(null),
    ground: z.enum(COLOR_NAMES).default("ground"),
    /** How wide the picture is in the world, as "1 km": an arrow under it says so. Empty: no arrow. */
    wide: z.string().default(""),
    /** When the number is there, as a share of the shot. Put it on the word that says it. */
    lands: z.number().min(0.1).max(1).default(0.6),
});
type Values = z.infer<typeof values>;

const CARRIER_WIDTH = 900;
const MOST_SAG = 90;
const ROPE = 215;
/** The figures are composed for a larger sheet and drawn so much smaller that the foot of the weight stays above the captions. */
const FIT = 0.86;
/** The first thing that happens is that the weight drops into the rope. */
const DROPS_AT = 0.17;

/** Where everything stands at one moment. */
interface Pose {
    /** How much of the number is there. */
    share: number;
    /** How far the weight pulls below its place at rest. */
    pull: number;
    rope: number;
    angle: number;
    size: number;
    drift: { x: number; y: number };
    face: { mood: Mood; look: { x: number; y: number }; shut: boolean; tremble: number };
}

/** It counts, it sags, and with the last tonne there is a jerk. */
function heavyPose(at: number, lands: number): Pose {
    const share = clamp01((at - DROPS_AT) / (lands - DROPS_AT)) ** 1.7;
    const [since, dropped] = [at - lands, at - DROPS_AT];
    const pull = jolt(since, { hz: 2.1, damp: 0.16 }) + 0.7 * jolt(dropped, { hz: 2.6, damp: 0.28 }) * (1 - share);
    const mood =
        (since > 0 && since < 0.5) || (dropped > 0 && dropped < 0.35) ? "scared" : share > 0.3 ? "strain" : "calm";
    return {
        share,
        pull,
        rope: ROPE * (1 - falling(at + 0.05, DROPS_AT + 0.05, 0.14)) + pull * 26,
        angle: Math.sin(at * 5.2) * 0.07 * (1 - share) + jolt(since, { hz: 1.1, damp: 0.12 }) * 0.13,
        size: mixed(0.62, 1, share) * (1 + 0.1 * jolt(since, { hz: 3.4, damp: 0.25 })),
        drift: { x: 0, y: 0 },
        face: {
            mood,
            look: { x: 0.1, y: ease(at, 0, 0.2) },
            shut: blinks(at, 3) && mood === "calm",
            tremble: share > 0.5 ? Math.sin(at * 60) * 2.4 : 0,
        },
    };
}

/** It weighs nothing any more: it floats along with closed eyes. */
const lightPose = (at: number): Pose => ({
    share: 1,
    pull: 0,
    rope: ROPE,
    angle: Math.sin(at * 1.1 - 0.9) * 0.09,
    size: 1,
    drift: { x: Math.sin(at * 1.1) * 46, y: Math.sin(at * 2.2) * 24 },
    face: { mood: "happy", look: { x: Math.sin(at * 0.9), y: -0.2 }, shut: at % 2.6 > 0.7, tremble: 0 },
});

/** The rope creaks. It looks at the weight, then at us, and has no answer. */
function askingPose(at: number, seconds: number): Pose {
    const up = ease(at, seconds * 0.42, seconds * 0.56);
    const creak = Math.sin(at * 47) * 0.016 * (1 - 0.6 * up);
    return {
        share: 1,
        pull: 0.12 * Math.sin(at * 7),
        rope: ROPE + 10 * Math.sin(at * 41) * (1 - 0.7 * up),
        angle: 0.05 * Math.sin(at * 3.2) + creak,
        size: 1,
        drift: { x: Math.sin(at * 38) * 2.5 * (1 - up), y: 0 },
        face: {
            mood: up < 0.5 ? "strain" : "scared",
            look: { x: 0.12 * (1 - up), y: mixed(1, -0.05, up) },
            shut: at > seconds * 0.42 && at < seconds * 0.48,
            tremble: Math.sin(at * 57) * 2 * (1 - up),
        },
    };
}

/** A number that counts up on an iron weight. Something has to carry it, and one sees that it is heavy. */
export class Counter extends Drawing<typeof values.shape> {
    readonly id = "counter";
    readonly title = "A number with its weight";
    readonly values = values;
    protected override readonly looks = ["faceAt", "mood", "ground", "lands"];

    protected override texts({ from, to, digits, unit, wide }: Values, language: string): string[] {
        const start = from === 0 || from === to ? "" : `${numberText(from, language, digits)} ${unit}`;
        return [start, `${numberText(to, language, digits)} ${unit}`, wide];
    }

    override pictures(raw: unknown): string[] {
        const { picture, backdrop } = this.values.parse(raw);
        return [picture, backdrop].filter((id) => id !== null);
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        const { mood, lands } = this.values.parse(raw);

        switch (mood) {
            case "heavy":
                return [
                    { atSec: DROPS_AT, sound: "thud", loud: 0.6 },
                    { atSec: lands * seconds, sound: "thud", loud: 1 },
                ];
            case "light":
                return [{ atSec: 0.05, sound: "whoosh", loud: 0.45 }];
            case "asks":
                return [{ atSec: seconds * 0.5, sound: "pop", loud: 0.8 }];
        }
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, width } = frame;
        const colors = colorsOf(frame);
        const lands = own.lands * seconds;
        const pose = {
            heavy: () => heavyPose(at, lands),
            light: () => lightPose(at),
            asks: () => askingPose(at, seconds),
        }[own.mood]();
        const hits =
            own.mood === "heavy"
                ? [
                      { at: DROPS_AT, power: 26 },
                      { at: lands, power: 46 },
                  ]
                : [];
        const shake = shaken(at, hits);
        this.behind(context, frame, own);
        context.save();
        // The question looks him in the eye: the camera comes nearer to the face.
        const near = own.mood === "asks" ? mixed(1, 1.09, ease(at, 0, seconds)) : 1;
        context.translate(width / 2 + shake.x, 8 + shake.y);
        context.scale(FIT * near, FIT * near);
        context.translate(-width / 2, 0);
        const middle = { x: width / 2 + pose.drift.x, y: 405 + pose.drift.y + pose.share * MOST_SAG + pose.pull * 60 };
        const hook = { x: middle.x, y: middle.y + 190 };

        if (own.wide) {
            this.width(context, { ...middle, text: own.wide, enter: spring(at - 0.3, { hz: 2.2, damp: 0.5 }), colors });
        }

        context.save();
        context.translate(hook.x, hook.y);
        context.rotate(pose.angle);
        this.ropes(context, pose.rope);
        this.weight(context, {
            y: pose.rope,
            size: pose.size,
            color: colors.ink,
            letters: colors.accent,
            text: this.words(own, frame, pose.share),
        });
        context.restore();

        if (own.picture) {
            this.carrier(context, frame, own, middle, pose);
        }

        const since = at - lands;

        if (own.mood === "heavy" && since > 0 && since < 0.32) {
            this.burst(context, { x: hook.x, y: hook.y + pose.rope + 190, share: since / 0.32, color: colors.paper });
        }

        if (own.mood === "asks") {
            this.questions(context, colors, at - seconds * 0.5);
        }

        context.restore();
    }

    /** An arrow with two points as long as the picture, between it and the weight. */
    private width(
        context: SKRSContext2D,
        {
            x,
            y,
            text,
            enter,
            colors,
        }: { x: number; y: number; text: string; enter: number; colors: Record<string, string> }
    ): void {
        if (enter <= 0.02) {
            return;
        }

        const half = (CARRIER_WIDTH / 2) * enter;
        context.save();
        context.translate(x, y + 372);
        context.lineCap = "round";
        context.lineJoin = "round";

        for (const [color, line] of [
            ["#ffffff", 34],
            [colors.ink ?? "", 14],
        ] as const) {
            context.beginPath();
            context.moveTo(-half, 0);
            context.lineTo(half, 0);

            for (const side of [-1, 1]) {
                context.moveTo(side * (half - 34), -30);
                context.lineTo(side * half, 0);
                context.lineTo(side * (half - 34), 30);
            }

            context.lineWidth = line;
            context.strokeStyle = color;
            context.stroke();
        }

        type(context, text, {
            x: 268 * enter,
            y: 0,
            size: 92,
            maxWidth: 210,
            color: "#ffffff",
            edge: { color: colors.ink ?? "", width: 14 },
        });
        context.restore();
    }

    private words({ from, to, unit, digits }: Values, { language }: DrawnFrame, share: number): string {
        const number = new Intl.NumberFormat(language, {
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
        });
        return [number.format(from + (to - from) * share), unit].filter(Boolean).join(" ");
    }

    private behind(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const color = colorsOf(frame)[own.ground];

        if (own.backdrop) {
            photo(context, frame, frame.picture(own.backdrop));
        } else if (own.mood === "heavy") {
            rays(context, frame, { color, turns: 0.03 });
        } else {
            sky(context, frame, { top: color, foot: lighter(color, 0.35) });
        }

        if (own.mood === "light") {
            this.passing(context, frame, own);
        }
    }

    /** Question marks that jump up around the head. */
    private questions(context: SKRSContext2D, colors: Record<string, string>, since: number): void {
        for (const [index, [x, y, size]] of (
            [
                [905, 170, 330],
                [170, 235, 220],
                [1000, 430, 170],
            ] as const
        ).entries()) {
            const enter = spring(since - index * 0.09, { hz: 2.6, damp: 0.34 });

            if (enter > 0.05) {
                context.save();
                context.translate(x, y);
                context.rotate(0.16 * (index === 1 ? -1 : 1) + 0.09 * Math.sin(since * 7 + index));
                context.scale(enter, enter);
                type(context, "?", {
                    x: 0,
                    y: 0,
                    size,
                    color: index === 1 ? (colors.pop ?? "") : (colors.accent ?? ""),
                    edge: { color: colors.ink ?? "", width: 16 },
                    depth: 14,
                    depthColor: colors.ink,
                });
                context.restore();
            }
        }
    }

    private ropes(context: SKRSContext2D, long: number): void {
        for (const [color, wide] of [
            ["#ffffff", 30],
            ["#7a4a21", 16],
            ["#c98a4b", 7],
        ] as const) {
            context.strokeStyle = color;
            context.lineWidth = wide;
            context.lineCap = "round";
            context.beginPath();
            context.moveTo(-90, -60);
            context.quadraticCurveTo(-30, long * 0.7, 0, long + 6);
            context.quadraticCurveTo(30, long * 0.7, 90, -60);
            context.stroke();
        }
    }

    /** The iron weight of an old scale, wider at its foot. */
    private weight(
        context: SKRSContext2D,
        { y, size, color, letters, text }: { y: number; size: number; color: string; letters: string; text: string }
    ): void {
        context.save();
        context.translate(0, y);
        context.scale(size, size);
        context.lineJoin = "round";
        const body = () => {
            context.beginPath();
            context.moveTo(-205, 64);
            context.lineTo(205, 64);
            context.lineTo(330, 360);
            context.lineTo(-330, 360);
            context.closePath();
        };
        const ring = (wide: number, stroke: string) => {
            context.beginPath();
            context.arc(0, 36, 44, 0, 7);
            context.lineWidth = wide;
            context.strokeStyle = stroke;
            context.stroke();
        };
        ring(54, "#ffffff");
        body();
        context.lineWidth = 78;
        context.strokeStyle = "#ffffff";
        context.stroke();
        ring(26, darker(color, 0.2));
        body();
        context.lineWidth = 50;
        context.strokeStyle = color;
        context.fillStyle = color;
        context.stroke();
        context.fill();
        // The light on the iron: one soft edge on the left, one line on top.
        context.save();
        body();
        context.clip();
        const shine = context.createLinearGradient(-330, 0, 330, 0);
        shine.addColorStop(0, "#ffffff44");
        shine.addColorStop(0.3, "#ffffff10");
        shine.addColorStop(1, "#00000055");
        context.fillStyle = shine;
        context.fillRect(-360, 0, 720, 400);
        context.restore();
        context.beginPath();
        context.moveTo(-196, 58);
        context.lineTo(190, 58);
        context.lineWidth = 9;
        context.lineCap = "round";
        context.strokeStyle = "#ffffff66";
        context.stroke();
        type(context, text, {
            x: 0,
            y: 222,
            size: 212,
            maxWidth: 560,
            color: letters,
            depth: 14,
            depthColor: darker(letters, 0.42),
        });
        context.restore();
    }

    private carrier(
        context: SKRSContext2D,
        frame: DrawnFrame,
        own: Values,
        { x, y }: { x: number; y: number },
        pose: Pose
    ): void {
        const { at } = frame;
        const { share, pull } = pose;
        const picture = frame.picture(own.picture ?? "");
        const { canvas, margin } = stickerOf(picture, { width: CARRIER_WIDTH, edge: 14, shadow: 22 });
        const [wide, tall] = [canvas.width, canvas.height];
        // Pulled long by the weight, and wide again when it jumps back.
        const long = own.mood === "light" ? 0.012 * Math.sin(at * 2.2) : 0.05 * share + pull * 0.07;
        context.save();
        context.translate(x, y);
        context.scale(1 - long * 0.7, 1 + long);
        context.drawImage(canvas, -wide / 2, -tall / 2);

        if (own.faceAt) {
            const { tremble, ...shown } = pose.face;
            const [eyesX, eyesY] = [
                margin - wide / 2 + own.faceAt.x * CARRIER_WIDTH,
                margin - tall / 2 + own.faceAt.y * (tall - 2 * margin),
            ];
            face(context, eyesX + tremble, eyesY, own.faceAt.size * CARRIER_WIDTH, shown);
        }

        context.restore();

        if (own.mood !== "light" && share > 0.55) {
            this.sweat(context, { x: x + 330, y: y - 40, at });
        }
    }

    private sweat(context: SKRSContext2D, { x, y, at }: { x: number; y: number; at: number }): void {
        for (let drop = 0; drop < 5; drop++) {
            const run = (at * 1.7 + drop / 5) % 1;
            const side = drop % 2 === 0 ? 1 : -1;
            const [px, py] = [
                x * (side > 0 ? 1 : 0) + (side > 0 ? 0 : 1080 - x) + side * run * 170,
                y - 130 * Math.sin(run * 2.4) + chance(drop) * 90,
            ];
            context.globalAlpha = 1 - run ** 3;
            context.beginPath();
            context.ellipse(px, py, 21, 32, side * (0.5 + run), 0, 7);
            context.fillStyle = "#ffffff";
            context.fill();
            context.beginPath();
            context.ellipse(px, py, 14, 24, side * (0.5 + run), 0, 7);
            context.fillStyle = "#1c7fe0";
            context.fill();
        }

        context.globalAlpha = 1;
    }

    /** Smaller copies far behind, so that the carrier is seen to travel. */
    private passing(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        if (!own.picture) {
            return;
        }

        const picture = frame.picture(own.picture);
        const shape = picture.height / picture.width;

        for (let index = 0; index < 5; index++) {
            const near = 0.35 + 0.5 * chance(index + 5);
            const wide = 330 * near + 90;
            const way = frame.width + 2 * wide;
            const x = way - ((chance(index) * way + frame.at * 260 * near) % way) - wide;
            context.globalAlpha = 0.35 + 0.35 * near;
            context.drawImage(picture, x, 130 + index * 330 + chance(index + 3) * 90, wide, wide * shape);
        }

        context.globalAlpha = 1;
    }

    private burst(
        context: SKRSContext2D,
        { x, y, share, color }: { x: number; y: number; share: number; color: string }
    ): void {
        context.strokeStyle = color;
        context.lineCap = "round";
        context.lineWidth = 20 * (1 - share);

        for (let line = 0; line < 14; line++) {
            const angle = (line / 14) * 2 * Math.PI + 0.2;
            const [from, to] = [390 + 240 * share, 440 + 330 * share];
            context.beginPath();
            context.moveTo(x + Math.cos(angle) * from, y + Math.sin(angle) * from * 0.8);
            context.lineTo(x + Math.cos(angle) * to, y + Math.sin(angle) * to * 0.8);
            context.stroke();
        }
    }
}
