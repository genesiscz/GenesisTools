import type { SKRSContext2D } from "@napi-rs/canvas";
import { darker } from "../../paint/colors";
import { clamp01 } from "../../paint/motion";
import { Actor, COLORS, type Pose, RAINBOW, TINTS } from "../actor";

/** The length of one wave. Red light has long waves and blue light short ones, and here one sees it. */
const WAVE: Readonly<Record<string, number>> = {
    [TINTS.red]: 132,
    [TINTS.orange]: 116,
    [TINTS.yellow]: 104,
    [RAINBOW[2]]: 104,
    [TINTS.green]: 88,
    [TINTS.blue]: 62,
    [TINTS.violet]: 50,
};

export interface Beam {
    /** From the start to the end, in the units of the world. */
    x: number;
    y: number;
    /** 0..1: how far it has come. */
    share: number;
    /** So many shorter rays leave its end into every direction, and how far they have come. */
    scatter: number;
    spread: number;
}

function wave(
    context: SKRSContext2D,
    { long, color, at, wide, high }: { long: number; color: string; at: number; wide: number; high: number }
): void {
    if (long < 4) {
        return;
    }

    const length = WAVE[color] ?? 0;
    context.beginPath();

    for (let x = 0; x <= long; x += 6) {
        // It is quiet where it begins, so that it leaves its source straight.
        const swing = length === 0 ? 0 : high * clamp01(x / 90) * Math.sin(((x - at * 420) / length) * 2 * Math.PI);
        context.lineTo(x, swing);
    }

    if (color !== TINTS.white && wide < 40) {
        // A pale edge, because blue light has to be seen before a blue sky.
        context.strokeStyle = "#ffffffd0";
        context.lineWidth = wide + 12;
        context.stroke();
    }

    context.strokeStyle = color;
    context.lineWidth = wide;
    context.stroke();
}

/** Light on its way, as a wave. It has no body: it goes from its spot to where "shine" sends it. */
export class Ray extends Actor {
    readonly id = "ray";
    readonly about =
        "a ray of light, drawn as a wave from its spot to the `to` of its act 'shine'; red has long waves, blue short ones, white and rainbow are sunlight. Act 'scatter' throws it into every direction at its end";
    readonly body = { left: -20, right: 20, top: -20, bottom: 20 };
    readonly face = null;
    override readonly colors = COLORS;

    paint(_context: SKRSContext2D, _pose: Pose): void {}

    beam(context: SKRSContext2D, { at, color, seed }: Pose, beam: Beam): void {
        const long = Math.hypot(beam.x, beam.y);
        const tints = color === "rainbow" ? RAINBOW : [color === "own" ? TINTS.white : TINTS[color]];
        context.save();
        context.lineCap = "round";
        context.lineJoin = "round";
        context.rotate(Math.atan2(beam.y, beam.x));

        for (const [index, tint] of tints.entries()) {
            const beside = (index - (tints.length - 1) / 2) * 21;
            context.save();
            context.translate(0, beside);
            wave(context, {
                long: long * beam.share,
                color: tint,
                at: at + seed,
                wide: tints.length > 1 ? 17 : 24,
                high: tints.length > 1 ? 5 : 24,
            });
            context.restore();
        }

        context.restore();

        if (beam.spread <= 0) {
            return;
        }

        context.save();
        context.translate(beam.x, beam.y);
        context.lineCap = "round";
        const count = Math.max(2, Math.round(beam.scatter));

        for (let one = 0; one < count; one++) {
            context.save();
            context.rotate(((one + 0.5) / count) * 2 * Math.PI + seed);
            context.translate(70, 0);
            const tint = tints[one % tints.length] ?? TINTS.white;
            const far = 330 * beam.spread;
            wave(context, { long: far, color: tint, at, wide: 17, high: 15 });
            context.translate(far, 0);
            context.beginPath();
            context.moveTo(34, 0);
            context.lineTo(-8, -26);
            context.lineTo(-8, 26);
            context.closePath();
            context.fillStyle = tint === TINTS.white ? tint : darker(tint, 0.05);
            context.fill();
            context.restore();
        }

        context.restore();
    }
}
