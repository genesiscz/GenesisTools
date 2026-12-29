import type { LookRow } from "./row";

/** The editor's own three looks, as it drew them before looks were data, and one with a dark line round each letter. */
const plate = {
    around: "text",
    shape: "round",
    color: "#000000",
    opacity: 0.72,
    padX: 0.7,
    padY: 0.38,
    radius: 0.45,
} as const;
const system = { font: "system", weight: 600 } as const;
const fade = { come: { how: "fade", ms: 200 }, leave: { how: "fade", ms: 200 } } as const;

export const CLASSIC: readonly LookRow[] = [
    {
        id: "plate",
        title: "Dark plate",
        group: "calm",
        about: "White letters on a dark plate.",
        look: { type: system, box: plate, ...fade },
    },
    {
        id: "plain",
        title: "Soft shadow",
        group: "calm",
        about: "White letters with a soft shadow.",
        look: { type: system, shadow: { opacity: 0.85, y: 0.04, blur: 0.25 }, ...fade },
    },
    {
        id: "karaoke",
        title: "Karaoke",
        group: "calm",
        about: "A whole line on a dark plate. The words take a colour as they are said.",
        look: {
            type: system,
            box: plate,
            card: { words: 0, letters: 0, lines: 0 },
            said: { fill: { color: "#FFD60A" }, keep: true },
            come: { how: "none" },
            leave: { how: "none" },
        },
    },
    {
        id: "outline",
        title: "Dark outline",
        group: "calm",
        about: "White letters with a dark line round each of them.",
        look: {
            type: { font: "inter", weight: 800 },
            outline: [{ color: "#101010", width: 0.1 }],
            shadow: { opacity: 0.5, y: 0.05, blur: 0.12 },
            accent: { fill: { color: "#FFD60A" } },
        },
    },
];
