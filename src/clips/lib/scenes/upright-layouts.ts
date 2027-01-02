import { defineParams } from "../params";
import { card, HEIGHT, ROOM, SWAP } from "./layout-params";
import type { LayoutRow } from "./layouts";

const UPRIGHT = ["9x16"] as const;
/** What a square picture can have too: none of them needs the height of an upright one. */
const UPRIGHT_AND_SQUARE = ["9x16", "1x1"] as const;

/**
 * Below the row of tabs of every app, left of the buttons and above the captions of a post (safe-zone.ts). The middle
 * stands a little left, because the buttons are on the right.
 */
const CARD_PLACE = { x: 0.44, y: 0.25 };

/** The layouts of an upright picture. A new one is a row here and nothing else. */
export const UPRIGHT_LAYOUTS: readonly LayoutRow[] = [
    {
        id: "split",
        formats: UPRIGHT_AND_SQUARE,
        title: "Face on top",
        about: "The camera above, the game below.",
        bands: [
            { parts: ["camera"], height: "camera" },
            { parts: ["game"], height: "rest" },
        ],
        cards: [],
        params: HEIGHT,
        captionY: null,
    },
    {
        id: "camera-below",
        formats: UPRIGHT,
        title: "Face below",
        about: "The game above, the camera below.",
        bands: [
            { parts: ["game"], height: "rest" },
            { parts: ["camera"], height: "camera" },
        ],
        cards: [],
        params: HEIGHT,
        captionY: null,
    },
    {
        id: "half",
        formats: UPRIGHT_AND_SQUARE,
        title: "Half and half",
        about: "The camera and the game get half of the picture each.",
        bands: [
            { parts: ["camera"], height: 0.5 },
            { parts: ["game"], height: "rest" },
        ],
        cards: [],
        params: SWAP,
        captionY: null,
    },
    {
        id: "camera-full",
        formats: UPRIGHT_AND_SQUARE,
        elsewhere: { "16x9": "face-fills" },
        title: "Only the face",
        about: "The camera fills the picture, and the head stays in the middle.",
        bands: [{ parts: ["camera"], height: 1 }],
        cards: [],
        params: [],
        captionY: 0.62,
    },
    {
        id: "camera-wide",
        formats: UPRIGHT,
        elsewhere: { "16x9": "face-fills" },
        title: "Face with room",
        about: "The camera with room around the head, on a soft copy of it. Nothing moves and no cap is cut.",
        bands: [{ parts: ["camera"], height: "whole" }],
        cards: [],
        backdrop: "camera",
        // The caption of a post takes more room below than the tabs of the app above.
        middle: 0.45,
        params: ROOM,
        captionY: 0.74,
    },
    {
        id: "game-full",
        formats: ["9x16", "16x9", "1x1"],
        title: "Only the game",
        about: "The game fills the picture. The camera does not show.",
        bands: [{ parts: ["game"], height: 1 }],
        cards: [],
        params: [],
        captionY: 0.62,
    },
    {
        id: "whole",
        formats: UPRIGHT,
        elsewhere: { "16x9": "as-streamed" },
        title: "Whole picture",
        about: "The wide picture as it was, on a soft background. Best for a page, a chat or a table that has to be read.",
        bands: [{ parts: ["picture"], height: "whole" }],
        cards: [],
        backdrop: "picture",
        params: [],
        captionY: 0.72,
    },
    {
        id: "small-camera",
        formats: UPRIGHT,
        title: "Face in a card",
        about: "The game fills the picture, and the camera is a small card on it.",
        bands: [{ parts: ["game"], height: 1 }],
        cards: [{ part: "camera", shape: "rounded", width: 0.46, place: CARD_PLACE }],
        params: card(0.46),
        captionY: 0.62,
    },
    {
        id: "round-camera",
        formats: UPRIGHT,
        title: "Round corner",
        about: "The game fills the picture, and the face stands in a circle on it.",
        bands: [{ parts: ["game"], height: 1 }],
        cards: [{ part: "camera", shape: "circle", width: 0.38, place: CARD_PLACE }],
        params: card(0.38),
        captionY: 0.62,
    },
    {
        id: "watching",
        formats: UPRIGHT,
        title: "He watches",
        about: "What he watches stands whole on top, and the camera fills the rest.",
        bands: [
            { parts: ["game"], height: "whole" },
            { parts: ["camera"], height: "rest" },
        ],
        cards: [],
        params: SWAP,
        captionY: null,
    },
    {
        id: "two-cameras",
        formats: UPRIGHT,
        title: "Two cameras",
        about: "Two people side by side above, the game below.",
        bands: [
            { parts: ["camera", "camera-2"], height: 0.36 },
            { parts: ["game"], height: "rest" },
        ],
        cards: [],
        params: [...defineParams([{ ...HEIGHT[0], default: 0.36 }]), ...SWAP],
        captionY: null,
    },
    {
        id: "two-people",
        formats: UPRIGHT,
        elsewhere: { "16x9": "face-fills" },
        title: "Two people",
        about: "Two people, one above the other, each one large. The game does not show.",
        bands: [
            { parts: ["camera-person"], height: 0.5 },
            { parts: ["camera-person-2"], height: "rest" },
        ],
        cards: [],
        params: SWAP,
        // On the chest of the upper one: below the line stands the cap of the other.
        captionY: 0.455,
    },
    {
        id: "speaker",
        formats: UPRIGHT,
        elsewhere: { "16x9": "face-fills" },
        title: "The one who speaks",
        about: "One of two people fills the picture, and it cuts to the other when he speaks.",
        bands: [{ parts: ["camera-person"], height: 1 }],
        cards: [],
        turns: ["camera-person", "camera-person-2"],
        params: [],
        captionY: 0.68,
    },
    {
        id: "two-games",
        formats: UPRIGHT,
        title: "Two games",
        about: "Two pictures of the game, one above the other, and the face in a circle between them.",
        bands: [
            { parts: ["game"], height: 0.5 },
            { parts: ["game-2"], height: "rest" },
        ],
        cards: [{ part: "camera", shape: "circle", width: 0.3, place: { x: 0.21, y: 0.5 }, optional: true }],
        params: [...SWAP, ...card(0.3)],
        captionY: 0.62,
    },
    {
        id: "detail",
        formats: UPRIGHT,
        title: "With a detail",
        about: "The camera above, the game below, and one part of the screen large on it: the map, the score, the kills.",
        bands: [
            { parts: ["camera"], height: "camera" },
            { parts: ["game"], height: "rest" },
        ],
        cards: [{ part: "detail", shape: "rounded", width: 0.44, place: { x: 0.28, y: 0.52 } }],
        params: [...HEIGHT, ...card(0.44)],
        captionY: null,
    },
];
