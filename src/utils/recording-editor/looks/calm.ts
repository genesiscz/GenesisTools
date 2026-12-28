import type { LookRow } from "./row";

/** Quiet looks: they stay out of the way of the picture. */
export const CALM: readonly LookRow[] = [
    {
        id: "quiet",
        title: "Quiet",
        group: "calm",
        about: "Soft white letters. Words that nobody has said yet stand there faintly.",
        look: {
            type: { font: "poppins", weight: 600, size: 0.86 },
            shadow: { opacity: 0.75, y: 0.04, blur: 0.28 },
            card: { words: 6, letters: 34 },
            come: { how: "fade", ms: 180 },
            said: { before: 0.45, keep: true },
            accent: { fill: { color: "#FFE08A" } },
            speakers: ["#FFFFFF", "#9BE7FF", "#FFD9A0"],
        },
    },
    {
        id: "clear",
        title: "Clear",
        group: "calm",
        about: "White letters with a dark line, whatever the picture behind them is.",
        look: {
            type: { font: "rubik", weight: 800, size: 0.95 },
            outline: [{ color: "#111318", width: 0.1 }],
            shadow: { opacity: 0.45, y: 0.05, blur: 0.14 },
            card: { words: 5, letters: 28 },
            come: { how: "rise", by: "text", ms: 160 },
            accent: { fill: { color: "#FFD60A" } },
            speakers: ["#FFFFFF", "#7CE0FF", "#FFC46B"],
        },
    },
];
