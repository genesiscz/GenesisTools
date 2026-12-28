import { type Built, ClipEffect } from "../clip-effect";
import { UPRIGHT_ONLY } from "../clip-format";
import { defineFact, type Moment, type Scene } from "../conditions";
import { defineParams, type ValuesOf } from "../params";
import { portraitFrame } from "./portrait";

const PARAMS = defineParams([
    {
        id: "size",
        label: "Size of the picture",
        kind: "number",
        min: 1,
        max: 3,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
    },
    {
        id: "side",
        label: "Which side shows when it is larger",
        kind: "number",
        min: 0,
        max: 1,
        step: 0.01,
        unit: "percent",
        default: 0.5,
        help: "0 is the left edge and 100 the right one.",
        after: "size",
    },
    {
        id: "stand",
        label: "Where it stands",
        kind: "choice",
        options: [
            { id: "top", title: "At the top" },
            { id: "center", title: "In the middle" },
            { id: "bottom", title: "At the bottom" },
        ],
        default: "center",
        main: true,
    },
    { id: "behind", label: "Colour behind it", kind: "color", default: "#000000", main: true },
    { id: "fade", label: "Second colour, for a soft change", kind: "color", default: null },
]);

const nobody = defineFact<true>({
    id: "nobody-to-follow",
    phrase: "the picture is wide and nobody is there to follow",
    none: ({ facts, context }) =>
        !facts.facts.some((fact) => fact.kind === "head" || fact.kind === "screen-text")
            ? "nobody has looked at the picture of this clip yet"
            : context.source.width / context.source.height <= context.canvas.width / context.canvas.height
              ? "the picture is as tall as the clip already"
              : "a person is there, and people watch the face",
    find({ facts, context: { source, canvas, layout } }) {
        const isWide = source.width / source.height > canvas.width / canvas.height;
        const isScanned = facts.facts.some((fact) => fact.kind === "head" || fact.kind === "screen-text");
        return isWide && isScanned && layout.every((span) => span.kind === "source")
            ? [
                  {
                      fromSec: 0,
                      toSec: facts.durationSec,
                      peakSec: 0,
                      score: 0.6,
                      sure: 1,
                      say: "no person fills it, and a tall crop would cut off both sides",
                      data: true,
                  },
              ]
            : [];
    },
});

/**
 * A wide picture with nobody to follow (an article, a slide, a game without a webcam). Without a frame of its own a
 * 9:16 export fills the height and cuts both sides off, so the text in it cannot be read.
 */
export class WholePicture extends ClipEffect<typeof PARAMS> {
    readonly id = "whole-picture";
    readonly title = "The whole picture";
    readonly about = "Shows the wide picture whole in the middle of the 9:16 screen, when nobody is there to follow.";
    readonly group = "picture";
    readonly worth = 0.92;
    readonly formats = UPRIGHT_ONLY;
    readonly params = PARAMS;
    readonly when = nobody;

    build(_moment: Moment, own: ValuesOf<typeof PARAMS>, { facts }: Scene): Built {
        const align = own.stand === "top" || own.stand === "bottom" ? own.stand : "center";
        const isUsual = own.size === 1 && align === "center";
        const layout = { align, scale: own.size, focus: { x: own.side, y: 0.5 } } as const;
        return {
            ops: [
                {
                    ...portraitFrame(isUsual ? undefined : layout),
                    fit: "contain",
                    background: own.fade
                        ? { kind: "gradient", colors: [own.behind, own.fade] }
                        : { kind: "color", colors: [own.behind] },
                },
            ],
            does: `Show the whole picture ${align === "center" ? "in the middle" : `at the ${align}`}`,
            fromSec: 0,
            toSec: facts.durationSec,
        };
    }
}

export const wholePicture = new WholePicture();
