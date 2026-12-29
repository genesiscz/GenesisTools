import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import type { Box, Fact, FactsFile } from "./facts";
import { OWNERS_LOOK } from "./look";
import { valueReader } from "./params";
import type { ClipContext, Proposal } from "./proposals";

/** Made-up facts for the tests of the director and its effects. */
export const SOURCE = { width: 1920, height: 1080 };
export const HEAD: Box = { x: 0.83, y: 0.1, width: 0.07, height: 0.13 };
export const WEBCAM: Box = { x: 0.739, y: 0, width: 0.261, height: 0.314 };

/** `mouthOpen` null: the lips were not measured, so his face says nothing for or against a moment. */
export const heads = (from: number, to: number, box: (sec: number) => Box, mouthOpen: number | null = 0): Fact[] =>
    Array.from({ length: Math.round((to - from) * 5) }, (_, index) => {
        const atSec = from + index / 5;
        return { kind: "head", atSec, box: box(atSec), mouthOpen };
    });

export const speech = (from: number, text: string, wordSec = 0.3): Fact[] =>
    text.split(" ").map((word, index) => ({
        kind: "word",
        fromSec: from + index * wordSec,
        toSec: from + (index + 1) * wordSec,
        text: word,
        estimated: false,
    }));

export const factsWith = (facts: Fact[], durationSec = 30): FactsFile => ({
    version: 1,
    movie: "/movies/streamer-a.mp4",
    durationSec,
    sensors: [],
    facts,
});

export const contextWith = (parts: Partial<ClipContext> = {}): ClipContext => ({
    clip: null,
    streamer: null,
    language: "cs",
    source: SOURCE,
    canvas: { width: 1080, height: 1920 },
    layout: [],
    kept: [{ fromSec: 0, toSec: 30 }],
    editorCaptions: false,
    viewers: new Set(),
    values: valueReader(() => []),
    look: OWNERS_LOOK,
    ...parts,
});

/** How close each zoom on a face goes: of the whole picture, or inside the part of the camera. */
export const closeness = (project: EditProject): number[] => [
    ...project.zooms.map((zoom) => zoom.scale),
    ...(project.layers?.media ?? []).flatMap(({ name, track }) => {
        const widths = (track ?? []).flatMap((key) => (key.crop ? [key.crop.width] : []));
        return name === "Closer to the face" ? [Math.round((widths[0] / Math.min(...widths)) * 100) / 100] : [];
    }),
];

export const of = (list: readonly Proposal[], effect: string) => list.filter((item) => item.effect === effect);
