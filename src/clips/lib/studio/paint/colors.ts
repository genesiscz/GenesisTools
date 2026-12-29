import type { DrawnFrame } from "../drawing";

const channels = (hex: string) => [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16));

/** A color between two others: 0 is the first one, 1 the second. */
export function blend(from: string, to: string, share: number): string {
    const [a, b] = [channels(from), channels(to)];
    const mixed = a.map((value, index) => Math.round(value + ((b[index] ?? 0) - value) * share));
    return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}
export const lighter = (color: string, share: number) => blend(color, "#ffffff", share);
export const darker = (color: string, share: number) => blend(color, "#000000", share);

/** The colors of a series by their work. A drawing asks for a color by its name and never by its place in the list. */
export const COLOR_NAMES = ["ground", "ink", "paper", "accent", "pop"] as const;
export type ColorName = (typeof COLOR_NAMES)[number];
const USUAL: Record<ColorName, string> = {
    ground: "#38a7f5",
    ink: "#16161d",
    paper: "#ffffff",
    accent: "#ffc93c",
    pop: "#ff7fb2",
};

export function colorsOf({ colors }: Pick<DrawnFrame, "colors">): Record<ColorName, string> {
    const named = COLOR_NAMES.map((name, index) => [name, colors[index] ?? USUAL[name]]);
    return Object.fromEntries(named);
}
