import { chance } from "../../paint/motion";
import { type CloudColors, cloudPicture, glow, type Stops, scattered, wash } from "../brush";
import type { Layer, Time } from "../place";
import { stars } from "./night";

/** What several places have over them: a sky with its sun or moon, stars, and clouds that wander. */

export interface Heaven {
    sky: Stops;
    /** The sun or the moon of the place, with the light around it. */
    disc: { x: number; y: number; radius: number; color: string; around: string; reach: number };
}

export const layer = (depth: number, paint: Layer["paint"]): Layer => ({ depth, paint });
/** The color of a place with its light, which is the same in every picture of a shot. */
export const still = (paint: Layer["paint"]): Layer => ({ depth: 0, isStill: true, paint });

/** The sky is so far away that it stands still. So it is painted once for a shot. */
export const heaven = (of: (time: Time) => Heaven): Layer =>
    still((context, { box, size, time, has }) => {
        const { sky, disc } = of(time);
        wash(context, box, sky, size);

        if (!has("sun") && !has("moon")) {
            glow(context, { ...disc, radius: disc.reach, color: disc.around, strength: 0.88 });
            context.beginPath();
            context.arc(disc.x, disc.y, disc.radius, 0, 7);
            context.fillStyle = disc.color;
            context.fill();
        }
    });

/** Only at night. */
export const starry = (count: number, foot: number): Layer =>
    layer(0.05, (context, { box, time, at }) => {
        if (time === "night") {
            stars(context, box, at, { count, foot });
        }
    });

interface Band {
    colors(time: Time): CloudColors;
    /** The foot of the highest and of the lowest cloud. */
    from: number;
    to: number;
    wide: readonly [number, number];
    gap: number;
    speed: number;
    seed: number;
}

export const wandering = (depth: number, { colors, from, to, wide, gap, speed, seed }: Band): Layer =>
    layer(depth, (context, { box, time, at }) => {
        const drift = at * speed;
        const seen = { ...box, left: box.left - drift, right: box.right - drift };
        scattered(seen, { gap, seed, room: wide[1] }, (x, index, luck) => {
            const own = wide[0] + (wide[1] - wide[0]) * luck ** 1.4;
            const y = from + (to - from) * chance(index * 5 + seed);

            if (y - own * 0.46 < box.bottom && y > box.top) {
                const picture = cloudPicture((((index + seed) % 5) + 5) % 5, colors(time));
                context.drawImage(picture, x + drift - own / 2, y - own * 0.46, own, own * 0.46);
            }
        });
    });
