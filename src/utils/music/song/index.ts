import { Key, pitchClass } from "../theory";
import type { Score } from "../types";
import { plan, Sketch, type SongLength } from "./sketch";
import type { Style } from "./style";
import { jumpUp } from "./styles/jump-up";
import { jungle } from "./styles/jungle";
import { liquid } from "./styles/liquid";
import { neuro } from "./styles/neuro";

export { SONG_LENGTHS, type SongLength } from "./sketch";
export type { Style } from "./style";

export const STYLES = { liquid, neuro, "jump-up": jumpUp, jungle } satisfies Record<string, Style>;
export type StyleName = keyof typeof STYLES;
export const STYLE_NAMES = Object.keys(STYLES) as StyleName[];

function styleName(value: string): StyleName {
    const plain = value.toLowerCase().replace(/[^a-z]/g, "");
    const name = STYLE_NAMES.find((style) => style.replace(/[^a-z]/g, "") === plain);

    if (!name) {
        throw new Error(`Unknown style ${value}; choose ${STYLE_NAMES.join(", ")}`);
    }

    return name;
}

/** A whole drum and bass song from a style and a number. The same number is the same song. */
export function composeSong(options: { style: string; seed?: number; key?: string; length?: SongLength }): Score {
    const name = styleName(options.style);
    const style: Style = STYLES[name];
    const seed = options.seed ?? 1;

    if (!Number.isInteger(seed) || seed < 0) {
        throw new Error("The seed must be a whole number from 0 up");
    }

    const choice = new Sketch(style.bpm, new Key(28, style.scale), seed + 1);
    const tonic = options.key ?? choice.pick(style.keys);
    // The lowest root that a sub can play: E1 to D#2.
    const root = 28 + ((pitchClass(tonic) + 8) % 12);
    const title = choice.pick(style.titles);
    const song = new Sketch(style.bpm, new Key(root, style.scale), seed + 1);
    const shape = plan(options.length ?? "full");
    const mix = style.compose(song, shape);
    return song.score({
        key: `${name}-${seed}`,
        title: `${title} (${name}, ${tonic} ${style.scale})`,
        bars: shape.bars,
        ...mix,
    });
}
