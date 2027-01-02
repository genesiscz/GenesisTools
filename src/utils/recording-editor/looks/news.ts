import type { LookRow } from "./row";

/** Looks of television. */
export const NEWS: readonly LookRow[] = [
    {
        id: "breaking",
        title: "Breaking news",
        group: "news",
        about: "White capitals on a red strip, as on television.",
        look: {
            type: { font: "barlow-condensed", weight: 700, case: "upper", size: 1.02, line: 1.36 },
            box: { around: "line", shape: "square", color: "#C8102E", padX: 0.34, padY: 0.2 },
            card: { words: 6, letters: 30 },
            come: { how: "slide", by: "line", ms: 190, gapMs: 90 },
            accent: { fill: { color: "#FFE14A" } },
            leave: { how: "slide", ms: 130 },
            speakers: ["#FFFFFF", "#FFE14A", "#BFE6FF"],
        },
    },
    {
        id: "white-strip",
        title: "White strip",
        group: "news",
        about: "Dark letters on a white strip. What is said turns red.",
        look: {
            type: { font: "oswald", weight: 600, size: 0.9, line: 1.5 },
            fill: { color: "#14161C" },
            box: { around: "line", shape: "round", color: "#FFFFFF", padX: 0.36, padY: 0.2, radius: 0.12 },
            card: { words: 5, letters: 26 },
            come: { how: "rise", by: "line", ms: 180, gapMs: 80 },
            said: { fill: { color: "#D5122B" } },
            accent: { fill: { color: "#D5122B" } },
            speakers: ["#14161C", "#0B57D0", "#0F7B46"],
        },
    },
    {
        id: "television",
        title: "Television",
        group: "news",
        about: "Whole sentences on a dark strip, as the subtitles of a film on television.",
        look: {
            type: { font: "poppins", weight: 600, size: 0.7, line: 1.5 },
            box: { around: "line", shape: "square", color: "#000000", opacity: 0.72, padX: 0.32, padY: 0.2 },
            card: { words: 9, letters: 42 },
            come: { how: "fade", ms: 100 },
            accent: { fill: { color: "#FFE27A" } },
            leave: { how: "fade", ms: 100 },
            speakers: ["#FFFFFF", "#FFF27A", "#8CF5FF"],
        },
    },
];
