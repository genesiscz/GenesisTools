import { defineParams } from "../params";
import { card, SWAP } from "./layout-params";
import type { LayoutRow } from "./layouts";

const WIDE = ["16x9"] as const;

const SHARE = defineParams([
    {
        id: "share",
        label: "How wide is the face",
        kind: "number",
        min: 0.28,
        max: 0.6,
        step: 0.01,
        unit: "percent",
        default: null,
        main: true,
        part: "seam",
    },
    { id: "swap", label: "The face on the other side", kind: "switch", default: false, main: true },
]);

/**
 * The layouts of a wide picture. The stream is as wide as the picture, so each of them has to show more than the stream
 * does: a larger face, or the game without what the stream lays over it. A new one is a row here and nothing else.
 */
export const WIDE_LAYOUTS: readonly LayoutRow[] = [
    {
        id: "as-streamed",
        formats: WIDE,
        title: "As it was streamed",
        about: "The picture of the stream. A banner at its edge stays out where that cuts nothing else.",
        bands: [{ parts: ["picture"], height: 1 }],
        cards: [],
        params: defineParams([
            { id: "clean", label: "Leave the banners out", kind: "switch", default: true, main: true },
        ]),
        captionY: 0.86,
    },
    {
        id: "game-corner",
        formats: WIDE,
        title: "Game, face in a corner",
        about: "The game fills the picture without the frames of the stream, and the face stands in a clean window in a corner.",
        bands: [{ parts: ["game"], height: 1 }],
        cards: [{ part: "camera", shape: "rounded", width: 0.29, place: "corner", most: 16 / 9 }],
        params: card(0.29, { min: 0.16, max: 0.5 }),
        captionY: 0.86,
    },
    {
        id: "face-beside",
        formats: WIDE,
        title: "Face beside the game",
        about: "The face is large at the side where his camera stands in the stream, and the game fills the rest.",
        bands: [{ parts: ["game", "camera"], height: 1, widths: ["rest", "face"], order: "stream" }],
        cards: [],
        params: SHARE,
        captionY: 0.86,
    },
    {
        id: "face-fills",
        formats: WIDE,
        title: "Only the face",
        about: "The camera fills the picture. Best while the game shows a menu or a blur, or while he tells a story.",
        bands: [{ parts: ["camera"], height: 1 }],
        cards: [],
        params: [],
        captionY: 0.86,
    },
    {
        id: "two-halves",
        formats: WIDE,
        title: "Two people side by side",
        about: "Two people who sit in one camera, each one large in a half of the picture. The game does not show.",
        bands: [{ parts: ["camera-person", "camera-person-2"], height: 1, order: "stream" }],
        cards: [],
        params: SWAP,
        captionY: 0.86,
    },
    {
        id: "two-windows",
        formats: WIDE,
        title: "Two cameras side by side",
        about: "Two people who have a camera each, each one large in a half of the picture. The game does not show.",
        bands: [{ parts: ["camera", "camera-2"], height: 1, order: "stream" }],
        cards: [],
        params: SWAP,
        captionY: 0.86,
    },
];
