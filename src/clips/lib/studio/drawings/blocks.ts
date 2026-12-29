import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import { z } from "zod";
import { Drawing, type DrawnFrame, type Hit, numberText } from "../drawing";
import { newCanvas } from "../paint/canvas";
import { COLOR_NAMES, colorsOf, darker, lighter } from "../paint/colors";
import { elephant, face, onlooker } from "../paint/figures";
import { rays } from "../paint/ground";
import { blinks, chance, falling, jolt, shaken, spring } from "../paint/motion";
import { stickerOf } from "../paint/sticker";
import { type } from "../paint/type";
import { wordFor, wordFormsSchema } from "../paint/word-forms";

const values = z.object({
    count: z.number().int().min(1).max(150),
    /** What falls: an elephant, or a plain block. */
    thing: z.enum(["elephant", "block"]).default("elephant"),
    /** Written on the badge under the number: "elephants". */
    label: wordFormsSchema.default(""),
    /** A cut-out picture that they fall on. Null: they fall on the ground. */
    picture: z.string().nullable().default(null),
    faceAt: z
        .object({ x: z.number(), y: z.number(), size: z.number() })
        .nullable()
        .default({ x: 0.55, y: 0.6, size: 0.1 }),
    /** Somebody small who stands under it. */
    onlooker: z.boolean().default(true),
    ground: z.enum(COLOR_NAMES).default("accent"),
    /** When the last one is there, as a share of the shot. */
    lands: z.number().min(0.1).max(1).default(0.62),
});
type Values = z.infer<typeof values>;

const CARRIER_WIDTH = 940;
const FALL_SEC = 0.34;
const FIRST_AT = 0.16;
/** Drawn so much smaller that the feet of the onlooker stand above the captions. */
const FIT = 0.87;
/** The width of one thing, and how far two of them stand apart. */
const THING = 120;
const APART = { x: 58, y: 43 };

interface Place {
    x: number;
    y: number;
    turn: number;
    kind: number;
}

/** A heap: each row has one less than the row below it. The middle ones fall first, so that it grows as a heap does. */
function heapOf(count: number): Place[] {
    const foot = Math.ceil((Math.sqrt(8 * count + 1) - 1) / 2);
    const places: Place[] = [];

    for (let row = 0; places.length < count; row++) {
        const wide = Math.max(1, foot - row);
        const line = Array.from({ length: wide }, (_, index) => index - (wide - 1) / 2).sort(
            (a, b) => Math.abs(a) - Math.abs(b)
        );

        for (const step of line.slice(0, count - places.length)) {
            const seed = places.length;
            places.push({
                x: step * APART.x + (chance(seed) - 0.5) * 26,
                y: -row * APART.y - (chance(seed + 70) - 0.5) * 14,
                turn: (chance(seed + 140) - 0.5) * 0.5,
                kind: Math.floor(chance(seed + 210) * 4),
            });
        }
    }

    return places;
}

/** So many of a thing that everybody knows, one after the other, until the last one is on the heap. */
export class Blocks extends Drawing<typeof values.shape> {
    readonly id = "blocks";
    readonly title = "So many of a known thing";
    readonly values = values;
    protected override readonly looks = ["faceAt", "onlooker", "ground", "lands"];

    protected override texts({ count, label }: Values, language: string): string[] {
        return [`${numberText(count, language)} ${wordFor(label, count, language)}`];
    }
    private readonly things = new Map<string, Canvas>();

    override pictures(raw: unknown): string[] {
        const { picture } = this.values.parse(raw);
        return picture ? [picture] : [];
    }

    override sounds(raw: unknown, seconds: number): Hit[] {
        const { lands } = this.values.parse(raw);
        return [
            { atSec: FIRST_AT, sound: "thud", loud: 0.6 },
            { atSec: lands * seconds, sound: "thud", loud: 0.9 },
        ];
    }

    protected paint(context: SKRSContext2D, frame: DrawnFrame, own: Values): void {
        const { at, seconds, width } = frame;
        const colors = colorsOf(frame);
        const places = heapOf(own.count);
        const last = own.lands * seconds;
        // The first ones come alone, so that one sees what they are. Then they pour.
        const hitAt = (index: number) => FIRST_AT + (last - FIRST_AT) * (index / Math.max(1, own.count - 1)) ** 0.62;
        const down = places.filter((_, index) => at >= hitAt(index)).length;
        const share = down / own.count;
        const shake = shaken(at, [
            { at: hitAt(0), power: 26 },
            { at: hitAt(1), power: 18 },
            { at: hitAt(2), power: 14 },
            { at: last, power: 34 },
        ]);
        const buzz = share > 0.05 && share < 1 ? Math.sin(at * 95) * 4 : 0;
        const pull = jolt(at - last, { hz: 2, damp: 0.18 });
        rays(context, frame, { color: colors[own.ground], y: 800, turns: -0.03 });
        context.save();
        context.translate(width / 2 + shake.x, 8 + shake.y + buzz);
        context.scale(FIT, FIT);
        context.translate(-width / 2, 0);
        const floor = own.picture ? 690 + share * 60 + pull * 34 + 20 * jolt(at - hitAt(0), { hz: 3 }) : 1230;

        if (own.picture) {
            this.carrier(context, frame, own, { y: floor, share, at });
        }

        for (const [index, place] of places.entries()) {
            const starts = hitAt(index) - FALL_SEC;

            if (at < starts) {
                continue;
            }

            const high = falling(at - starts, FALL_SEC, 0.05);
            const since = at - hitAt(index);
            const flat = since > 0 ? 0.32 * Math.exp(-since * 9) * Math.cos(since * 26) : -0.12;
            // The heap follows the hump of what carries it.
            const hump = own.picture ? 74 * Math.exp(-(((place.x + 130) / 190) ** 2)) - 26 : 0;
            this.thing(context, own, colors, {
                x: width / 2 + place.x,
                y: floor + place.y - hump - high * 1500,
                turn: place.turn * (1 - high) + high * place.turn * 4,
                flat,
                kind: place.kind,
            });
        }

        if (own.onlooker) {
            const scared = share > 0.12;
            const duck = scared ? 0.02 * Math.sin(at * 32) : 0;
            // The shadow of what hangs up there grows around the feet.
            context.beginPath();
            context.ellipse(width / 2, 1322, 190 + 230 * share, 26 + 12 * share, 0, 0, 7);
            context.fillStyle = `${darker(colors[own.ground], 0.7)}66`;
            context.fill();
            onlooker(context, width / 2, 1325, 235, {
                shirt: colors.pop,
                mood: scared ? "scared" : "calm",
                lean: duck,
            });
        }

        context.restore();
        this.badge(context, colors, { down, at, done: at - last, label: wordFor(own.label, down, frame.language) });
    }

    private carrier(
        context: SKRSContext2D,
        frame: DrawnFrame,
        own: Values,
        { y, share, at }: { y: number; share: number; at: number }
    ): void {
        const { canvas, margin } = stickerOf(frame.picture(own.picture ?? ""), {
            width: CARRIER_WIDTH,
            edge: 14,
            shadow: 22,
        });
        const long = -0.07 * share;
        context.save();
        // It hangs with its back under the heap and gets flat.
        context.translate(frame.width / 2, y + 95);
        context.scale(1 - long * 0.5, 1 + long);
        context.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);

        if (own.faceAt) {
            const tremble = share > 0.2 ? Math.sin(at * 62) * 2.4 : 0;
            face(
                context,
                margin - canvas.width / 2 + own.faceAt.x * CARRIER_WIDTH + tremble,
                margin - canvas.height / 2 + own.faceAt.y * (canvas.height - 2 * margin),
                own.faceAt.size * CARRIER_WIDTH,
                {
                    mood: share > 0.25 ? "strain" : share > 0 ? "scared" : "calm",
                    look: { x: 0, y: -1 },
                    shut: share === 1 && blinks(at, 4),
                }
            );
        }

        context.restore();
    }

    private thing(
        context: SKRSContext2D,
        own: Values,
        colors: Record<string, string>,
        place: { x: number; y: number; turn: number; flat: number; kind: number }
    ): void {
        const tones = [colors.pop, lighter(colors.pop ?? "", 0.35), "#8fa3b8", "#b9c7d6"];
        const color = tones[place.kind] ?? "#8fa3b8";
        const key = own.thing + color;
        const plain = this.things.get(key) ?? (own.thing === "elephant" ? elephant(color) : block(color));
        this.things.set(key, plain);
        const { canvas } = stickerOf(plain, { width: THING * 2, edge: 9, shadow: 0 });
        context.save();
        context.translate(place.x, place.y);
        context.rotate(place.turn);
        context.scale((1 + place.flat) * (place.kind % 2 === 0 ? 0.5 : -0.5), (1 - place.flat) * 0.5);
        context.drawImage(canvas, -canvas.width / 2, -canvas.height + 14);
        context.restore();
    }

    /** A badge with notches, as the app has it for the number of viewers who clipped. */
    private badge(
        context: SKRSContext2D,
        colors: Record<string, string>,
        { down, at, done, label }: { down: number; at: number; done: number; label: string }
    ): void {
        const enter = spring(at - 0.08, { hz: 2.6, damp: 0.42 });
        const punch = 1 + 0.16 * jolt(done, { hz: 2.6, damp: 0.22 }) + (done < 0 ? 0.03 * Math.sin(at * 40) : 0);
        context.save();
        context.translate(236, 400);
        context.rotate(-0.1 + 0.05 * Math.sin(at * 2));
        context.scale(enter * punch, enter * punch);

        for (const [radius, color] of [
            [196, "#ffffff"],
            [180, colors.ink ?? "#16161d"],
        ] as const) {
            context.beginPath();

            for (let step = 0; step <= 160; step++) {
                const angle = (step / 160) * 2 * Math.PI;
                const reach = radius + 9 * Math.cos(angle * 16);
                context.lineTo(Math.cos(angle) * reach, Math.sin(angle) * reach);
            }

            context.closePath();
            context.fillStyle = color;
            context.fill();
        }

        type(context, String(down), {
            x: 0,
            y: label ? -22 : 0,
            size: 170,
            maxWidth: 290,
            color: colors.accent ?? "#ffc93c",
            depth: 10,
        });

        if (label) {
            type(context, label, { x: 0, y: 84, size: 54, maxWidth: 270, color: "#ffffff", letters: "plain" });
        }

        context.restore();
    }
}

/** A plain block with a lid, 200 x 150. */
function block(color: string): Canvas {
    const canvas = newCanvas(400, 300);
    const context = canvas.getContext("2d");
    context.scale(2, 2);

    for (const [fill, y, tall] of [
        [darker(color, 0.25), 46, 100],
        [color, 46, 74],
        [lighter(color, 0.35), 34, 26],
    ] as const) {
        context.beginPath();
        context.roundRect(24, y, 152, tall, 12);
        context.fillStyle = fill;
        context.fill();
    }

    return canvas;
}
