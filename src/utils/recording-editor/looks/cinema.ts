import type { LookRow } from "./row";

/** Looks of films and posters. */
export const CINEMA: readonly LookRow[] = [
    {
        id: "film",
        title: "Film",
        group: "cinema",
        about: "Cream letters with feet, as under a film.",
        look: {
            type: { font: "dm-serif-display", weight: 400, size: 0.94 },
            fill: { color: "#FFF4D8" },
            shadow: { opacity: 0.9, y: 0.04, blur: 0.24 },
            card: { words: 7, letters: 36 },
            come: { how: "fade", ms: 260 },
            accent: { fill: { color: "#FFC857" } },
            leave: { how: "fade", ms: 220 },
            speakers: ["#FFF4D8", "#CFE8FF", "#FFC857"],
        },
    },
    {
        id: "poster",
        title: "Poster",
        group: "cinema",
        about: "High narrow capitals that come out of the haze.",
        look: {
            type: { font: "bebas-neue", weight: 400, case: "upper", size: 1.45, spacing: 0.05 },
            shadow: { opacity: 0.8, y: 0.03, blur: 0.22 },
            card: { words: 3, letters: 18 },
            come: { how: "blur", by: "text", ms: 320 },
            accent: { fill: { color: "#FF4438" } },
            leave: { how: "blur", ms: 220 },
            speakers: ["#FFFFFF", "#FFD38A", "#A9D8FF"],
        },
    },
    {
        id: "quote",
        title: "Quote",
        group: "cinema",
        about: "Leaning book letters, word by word with the voice.",
        look: {
            type: { font: "playfair-display", weight: 700, italic: true, size: 1 },
            shadow: { opacity: 0.85, y: 0.04, blur: 0.24 },
            card: { words: 5, letters: 28 },
            show: "said",
            come: { how: "blur", by: "word", ms: 260 },
            accent: { fill: { color: "#F5C969" } },
            leave: { how: "fade", ms: 200 },
            speakers: ["#FFFFFF", "#F5C969", "#BFD9FF"],
        },
    },
    {
        id: "typewriter",
        title: "Typewriter",
        group: "cinema",
        about: "Typed letter by letter, as the first line of a crime story.",
        look: {
            type: { font: "courier-prime", weight: 700, size: 0.96 },
            shadow: { opacity: 0.95, y: 0.03, blur: 0.16 },
            card: { words: 5, letters: 26 },
            show: "said",
            come: { how: "type", by: "letter", ms: 0, gapMs: 30 },
            accent: { fill: { color: "#FF6B5E" } },
            leave: { how: "none" },
            speakers: ["#FFFFFF", "#FFE08A", "#A7E3FF"],
        },
    },
];
