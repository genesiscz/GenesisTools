import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import type { SKRSContext2D } from "@napi-rs/canvas";
import type { DrawnFrame, Picture } from "../studio/drawing";
import type { Paint } from "../studio/encode";
import { readyToPaint } from "../studio/paint/canvas";
import { rays } from "../studio/paint/ground";
import { spring } from "../studio/paint/motion";
import { stickerOf } from "../studio/paint/sticker";
import { measured, type, wrapped } from "../studio/paint/type";
import type { Card } from "./cards";

/** What a card looks like: fat words over the heads of the streamers, on one colour that moves a little. */

const INK = "#16161D";
const PAPER = "#FFFFFF";
type Size = FrameFormat["full"];

/** How wide a head is and where its middle stands, as shares of the width, by how many there are. */
const WIDE = [
    { width: 0.42, middles: [0.5] },
    { width: 0.36, middles: [0.19, 0.81] },
    { width: 0.32, middles: [0.17, 0.5, 0.83] },
    { width: 0.27, middles: [0.13, 0.377, 0.623, 0.87] },
];
const TALL = [
    { width: 0.94, middles: [0.5] },
    { width: 0.66, middles: [0.27, 0.73] },
    { width: 0.5, middles: [0.2, 0.5, 0.8] },
    { width: 0.42, middles: [0.15, 0.38, 0.62, 0.85] },
];

interface Words {
    lines: string[];
    size: number;
}

const LINE = 1.12;
/** Below the words the heads begin. */
const WORDS_HEIGHT = 0.38;

/** The words as large as they fit over the heads. */
function fitted(context: SKRSContext2D, text: string, { width, height }: Size): Words {
    const short = Math.min(width, height);
    const maxWidth = width * 0.88;
    // "December: the best six" is read in two breaths, so a line ends at the colon.
    const phrases = text.split(/(?<=:)\s+/u);
    const linesAt = (size: number) => phrases.flatMap((phrase) => wrapped(context, phrase, { size, maxWidth }));
    const least = short * 0.06;

    for (let size = short * 0.19; size > least; size *= 0.94) {
        const lines = linesAt(size);
        const isIn = lines.every((line) => measured(context, line, { size }).width <= maxWidth);

        if (isIn && lines.length * size * LINE <= height * WORDS_HEIGHT) {
            return { lines, size };
        }
    }

    return { lines: linesAt(least), size: least };
}

function drawHeads(context: SKRSContext2D, heads: readonly Picture[], at: number, { width, height }: Size): void {
    const isWide = width > height;
    const place = (isWide ? WIDE : TALL)[heads.length - 1];
    const usual = Math.min(width * (place?.width ?? 0), height * (isWide ? 0.7 : 0.5));
    const unit = Math.min(width, height) / 1080;
    // A head with both shoulders is a wide picture: at the usual width it is short, and its face lies at the lower edge.
    const widest = Math.max(usual, (width * 0.92) / heads.length);
    const widthOf = (head: Picture) =>
        Math.min(widest, Math.max(usual, (height * (isWide ? 0.5 : 0.28) * head.width) / head.height));

    for (const [index, head] of heads.entries()) {
        const wide = Math.round(widthOf(head));
        const { canvas, margin } = stickerOf(head, {
            width: wide,
            ...{ edge: Math.round(13 * unit), shadow: Math.round(14 * unit) },
        });
        // Their faces are there in the first picture already, because that one is often seen alone.
        const rest = 1 - spring(at + 0.16 - index * 0.05, { hz: 1.7, damp: 0.55 });
        // Never so high that the straight lower end of the picture is seen.
        const under = Math.max(-margin * 0.5, rest * canvas.height * 0.4);
        context.save();
        const middle = Math.min(width - wide / 2, Math.max(wide / 2, width * (place?.middles[index] ?? 0.5)));
        context.translate(middle, height + 2 * margin + 8 * unit + under);
        context.rotate(Math.sin(at * 1.9 + index * 2.1) * 0.016);
        context.drawImage(canvas, -canvas.width / 2, -canvas.height + Math.sin(at * 2.4 + index * 1.6) * 5 * unit);
        context.restore();
    }
}

/** Something that comes up to its size around its own middle. */
function popped(context: SKRSContext2D, x: number, y: number, share: number, draw: () => void): void {
    if (share <= 0.01) {
        return;
    }

    context.save();
    context.translate(x, y);
    context.scale(share, share);
    context.translate(-x, -y);
    draw();
    context.restore();
}

function drawLine(context: SKRSContext2D, text: string, { x, y, unit }: { x: number; y: number; unit: number }): void {
    const wanted = { size: 50 * unit, letters: "plain" as const, maxWidth: context.canvas.width * 0.8 };
    const { size, width } = measured(context, text, wanted);
    const [padX, tall] = [size * 0.72, size * 1.8];
    context.fillStyle = INK;
    context.beginPath();
    context.roundRect(x - width / 2 - padX, y - tall / 2, width + 2 * padX, tall, tall / 2);
    context.fill();
    type(context, text, { ...wanted, x, y, color: PAPER });
}

/** Loads the pictures of a card and answers how each frame of it is drawn. */
export async function cardPainter(card: Card, size: Size): Promise<Paint> {
    const { loadImage } = await readyToPaint();
    const { width, height } = size;

    if (card.picture) {
        const picture = await loadImage(card.picture);
        const share = Math.max(width / picture.width, height / picture.height);
        const [wide, tall] = [picture.width * share, picture.height * share];
        return (context) => context.drawImage(picture, (width - wide) / 2, (height - tall) / 2, wide, tall);
    }

    const heads = await Promise.all(card.heads.map((path) => loadImage(path)));
    const unit = Math.min(width, height) / 1080;
    const x = width / 2;
    let words: Words | undefined;
    return (context, at) => {
        words ??= fitted(context, card.words, size);
        const { lines, size: letters } = words;
        const step = letters * LINE;
        const block = step * lines.length + (card.line ? 120 * unit : 0);
        // Over the heads; without them in the middle.
        const top = heads.length > 0 ? height * (width > height ? 0.055 : 0.09) : (height - block) / 2;
        const frame: DrawnFrame = {
            ...{ at, seconds: card.seconds, width, height, colors: [card.color], language: "", sources: [] },
            picture: () => {
                throw new Error("A card has no found pictures");
            },
        };
        rays(context, frame, { color: card.color, y: height * 0.72, count: 16, turns: 0.018 });
        drawHeads(context, heads, at, size);
        popped(context, x, top + block / 2, 0.84 + 0.16 * spring(at + 0.06), () => {
            for (const [index, line] of lines.entries()) {
                type(context, line, {
                    ...{ x, y: top + step * (index + 0.5), size: letters, color: PAPER },
                    ...{ edge: { color: INK, width: letters * 0.07 }, depth: letters * 0.07, depthColor: INK },
                });
            }
        });

        if (card.line) {
            const line = card.line;
            const y = top + step * lines.length + 76 * unit;
            popped(context, x, y, spring(at - 0.12), () => drawLine(context, line, { x, y, unit }));
        }
    };
}
