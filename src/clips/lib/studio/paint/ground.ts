import type { Canvas, SKRSContext2D } from "@napi-rs/canvas";
import type { DrawnFrame, Picture } from "../drawing";
import { newCanvas } from "./canvas";
import { darker, lighter } from "./colors";
import { chance } from "./motion";

/** What stands behind everything: never one flat color, and never still. */

/** Wide rays that turn slowly around a point, in two close tones of one color. */
export function rays(
    context: SKRSContext2D,
    frame: DrawnFrame,
    options: { color: string; x?: number; y?: number; count?: number; turns?: number }
): void {
    if (frame.bare) {
        return;
    }

    const { width, height, at } = frame;
    const { color, x = width / 2, y = height * 0.36, count = 14, turns = 0.02 } = options;
    context.fillStyle = color;
    context.fillRect(0, 0, width, height);
    const far = Math.hypot(width, height);
    context.fillStyle = lighter(color, 0.13);

    for (let ray = 0; ray < count; ray++) {
        const from = (ray / count + at * turns) * 2 * Math.PI;
        context.beginPath();
        context.moveTo(x, y);
        context.lineTo(x + Math.cos(from) * far, y + Math.sin(from) * far);
        context.lineTo(x + Math.cos(from + Math.PI / count) * far, y + Math.sin(from + Math.PI / count) * far);
        context.fill();
    }

    shade(context, frame, color);
}

const covers = new WeakMap<Picture, Canvas>();
/** A photo behind the figures is a little larger than the frame, so that it can move. */
const COVER = 1.16;

/** A real picture as the ground. It comes slowly nearer, and it is a little darker than the figures in front of it. */
export function photo(context: SKRSContext2D, frame: DrawnFrame, picture: Picture): void {
    if (frame.bare) {
        return;
    }

    const { width, height, at, seconds } = frame;
    const kept = covers.get(picture) ?? newCanvas(Math.round(width * COVER), Math.round(height * COVER));

    if (!covers.has(picture)) {
        const share = Math.max(kept.width / picture.width, kept.height / picture.height);
        const [wide, tall] = [picture.width * share, picture.height * share];
        kept.getContext("2d").drawImage(picture, (kept.width - wide) / 2, (kept.height - tall) / 2, wide, tall);
        covers.set(picture, kept);
    }

    const zoom = 0.88 + 0.12 * Math.min(1, at / seconds);
    context.drawImage(
        kept,
        (width - kept.width * zoom) / 2,
        (height - kept.height * zoom) / 2,
        kept.width * zoom,
        kept.height * zoom
    );
    context.fillStyle = "#10204030";
    context.fillRect(0, 0, width, height);
}

/** Darker at the foot, so that the captions stand on calm ground. */
export function shade(context: SKRSContext2D, { width, height }: DrawnFrame, color: string): void {
    const down = context.createLinearGradient(0, height * 0.55, 0, height);
    down.addColorStop(0, `${darker(color, 0.4)}00`);
    down.addColorStop(1, `${darker(color, 0.4)}aa`);
    context.fillStyle = down;
    context.fillRect(0, 0, width, height);
}

/** A sky from one color to another, with streaks of air that pass by at `speed` pixels in a second (up is positive). */
export function sky(
    context: SKRSContext2D,
    frame: DrawnFrame,
    options: { top: string; foot: string; speed?: number; streaks?: number }
): void {
    if (frame.bare) {
        return;
    }

    const { width, height, at } = frame;
    const { top, foot, speed = 0, streaks = 18 } = options;
    const down = context.createLinearGradient(0, 0, 0, height);
    down.addColorStop(0, top);
    down.addColorStop(1, foot);
    context.fillStyle = down;
    context.fillRect(0, 0, width, height);

    if (speed === 0) {
        return;
    }

    context.strokeStyle = "#ffffff";
    context.lineCap = "round";

    for (let streak = 0; streak < streaks; streak++) {
        const near = 0.4 + chance(streak) * 0.8;
        const long = 160 * near + 60;
        const way = height + 2 * long;
        const y = way - ((((chance(streak + 40) * way + at * speed * near) % way) + way) % way) - long;
        const x = chance(streak + 80) * width;
        context.globalAlpha = 0.1 + 0.16 * near;
        context.lineWidth = 7 * near;
        context.beginPath();
        context.moveTo(x, y);
        context.lineTo(x, y + long);
        context.stroke();
    }

    context.globalAlpha = 1;
}
