import type { SKRSContext2D } from "@napi-rs/canvas";
import { circles } from "../brush";

/** A cat that sleeps under a table. It breathes, and the tip of its tail beats now and then. */
export function cat(
    context: SKRSContext2D,
    { x, foot, size, at, fur, dark }: { x: number; foot: number; size: number; at: number; fur: string; dark: string }
): void {
    const breath = 1 + 0.025 * Math.sin(at * 2);
    const beat = Math.max(0, Math.sin(at * 1.7)) * 16;
    context.save();
    context.translate(x, foot);
    context.scale(size, size);
    context.fillStyle = "#1a0f2a30";
    context.beginPath();
    context.ellipse(0, 0, 168, 16, 0, 0, 7);
    context.fill();
    context.lineCap = "round";
    context.lineJoin = "round";
    context.fillStyle = fur;
    context.beginPath();
    context.ellipse(24, -56 * breath, 128, 58 * breath, 0, 0, 7);
    context.fill();
    context.strokeStyle = dark;
    context.lineWidth = 11;
    context.beginPath();

    for (const [stripe, long] of [
        [30, 30],
        [66, 36],
        [102, 28],
    ] as const) {
        context.moveTo(stripe, -110 * breath + Math.abs(stripe - 50) * 0.22);
        context.quadraticCurveTo(stripe + 12, -96, stripe + 6, -110 + long + 16);
    }

    context.stroke();
    // The tail lies around the body up to the nose.
    context.strokeStyle = fur;
    context.lineWidth = 30;
    context.beginPath();
    context.moveTo(140, -40);
    context.bezierCurveTo(170, 4, 70, -4, 10, -14);
    context.quadraticCurveTo(-26, -20, -44, -16 - beat);
    context.stroke();
    context.strokeStyle = dark;
    context.beginPath();
    context.moveTo(-22, -18 - beat * 0.5);
    context.lineTo(-44, -16 - beat);
    context.stroke();
    context.fillStyle = fur;
    context.beginPath();

    for (const side of [-1, 1]) {
        context.moveTo(-92 + side * 50, -76);
        context.lineTo(-92 + side * 46, -132);
        context.lineTo(-92 + side * 8, -106);
        context.closePath();
    }

    context.fill();
    circles(context, [[-92, -62, 56]]);
    context.fill();
    context.fillStyle = "#fff1dc";
    context.beginPath();
    context.ellipse(-92, -42, 28, 21, 0, 0, 7);
    context.fill();
    context.strokeStyle = "#3a1f2a";
    context.lineWidth = 6;
    context.beginPath();

    for (const side of [-1, 1]) {
        context.moveTo(-92 + side * 36, -66);
        context.quadraticCurveTo(-92 + side * 25, -56, -92 + side * 14, -66);
        context.moveTo(-92, -42);
        context.quadraticCurveTo(-92 + side * 8, -34, -92 + side * 15, -40);
    }

    context.stroke();
    context.fillStyle = "#ff8f9f";
    context.beginPath();
    context.ellipse(-92, -50, 7, 5, 0, 0, 7);
    context.fill();
    context.restore();
}
