import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { Scene } from "../conditions";
import type { Span } from "./cover";
import { hiddenMouth, mouthDuring } from "./mouth";

/** What is seen while a word is hidden. Everything that lies on the mouth goes with the head. A new way is a row here. */
export interface PictureWay {
    id: string;
    title: string;
    /** After "and" in the sentence about a word; null: nothing to say. */
    what: string | null;
    /** Controls that say something only with it. */
    uses?: readonly string[];
    /** Undefined: it cannot be drawn, because no face is seen there. */
    draw(span: Span, wish: PictureWish, scene: Scene): EditOp[] | undefined;
}

export interface PictureWish {
    /** Times the usual size. */
    size: number;
}

export const PICTURE_WAYS: readonly PictureWay[] = [
    { id: "none", title: "Nothing", what: null, draw: () => [] },
    {
        id: "bar",
        title: "Black bar",
        what: "a black bar over the mouth",
        uses: ["bar"],
        draw(span, { size }, { facts }) {
            const path = mouthDuring(facts, span, size);
            return path && hiddenMouth(path, span, { style: "black", label: "Bleep: bar" });
        },
    },
    {
        id: "pixels",
        title: "Pixels",
        what: "pixels over the mouth",
        uses: ["bar"],
        draw(span, { size }, { facts }) {
            // Pixels hide the lips only when they are a little more than the lips.
            const path = mouthDuring(facts, span, size * 1.3);
            return path && hiddenMouth(path, span, { style: "pixelate", label: "Bleep: pixels" });
        },
    },
    // It stands on the finished picture, so it is an effect of its own (effects/mouth-sticker.ts) that comes and goes with the word.
    { id: "sticker", title: "Sticker", what: "a sticker on the mouth", uses: ["bar", "sticker"], draw: () => [] },
];

export const pictureWay = (id: string): PictureWay => PICTURE_WAYS.find((way) => way.id === id) ?? PICTURE_WAYS[0];
