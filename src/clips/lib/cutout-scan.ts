import { dirname, join, parse } from "node:path";
import { type CutoutInput, type CutoutJudgement, chooseFrame, frameRank, judgeCutout } from "./cutout";
import { type Box, type FactsFile, factsOf } from "./facts";
import { isWebcam } from "./layout";
import { type CutoutLines, runNativeScan } from "./native-scan";

export interface Cutout extends CutoutJudgement {
    /** The transparent PNG of the person when `method` is set; show it only when the verdict is "show". */
    path: string | null;
    atSec: number | null;
    /** Where the face stands in the PNG, 0..1 of its sides; null without a PNG. */
    head: Pick<Box, "x" | "y" | "width"> | null;
    /** Vision's face capture quality of the chosen frame, 0..1. */
    quality: number | null;
}

/**
 * Where the face stands in the PNG. The sensor cuts head and shoulders out of the window (`bustCut` in
 * CutoutMask.swift): 2.4 faces wide and as high as wide, with three quarters of a face above it. `aspect` is the width
 * of the picture over its height, because the shares count from different sides.
 */
export function headInBust(face: Box, window: Box | null, aspect: number): Pick<Box, "x" | "y" | "width"> {
    const box = window ?? { x: 0, y: 0, width: 1, height: 1 };
    const side = face.width * 2.4;
    const x = face.x + face.width / 2 - side / 2;
    const y = face.y - face.height * 0.75;
    const left = Math.max(x, box.x);
    const top = Math.max(y, box.y);
    const width = Math.min(x + side, box.x + box.width) - left;
    const height = Math.min(y + side * aspect, box.y + box.height) - top;
    return width <= 0 || height <= 0
        ? { x: (face.x - box.x) / box.width, y: (face.y - box.y) / box.height, width: face.width / box.width }
        : { x: (face.x - left) / width, y: (face.y - top) / height, width: face.width / width };
}

/** The folder of the PNGs, beside the movie. */
export function cutoutDir(movie: string): string {
    return join(dirname(movie), `${parse(movie).name}.cutout`);
}

/** The window that stands there longest and clearest; the person fills the picture when there is none. */
function windowOf(facts: FactsFile): { box: Box; fromSec: number; toSec: number } | null {
    const windows = factsOf(facts, "webcam-box").filter(isWebcam);
    return windows.sort((a, b) => (b.toSec - b.fromSec) * b.score - (a.toSec - a.fromSec) * a.score)[0] ?? null;
}

/** The usual width of the face over the clip: one frame where the face leans in would not say how large it is. */
function usualWidth(readings: ReadonlyArray<{ width: number }>): number {
    const widths = readings.map((reading) => reading.width).sort((a, b) => a - b);
    return widths[Math.floor(widths.length / 2)] ?? 0;
}

function inputOf(lines: CutoutLines, hasWindow: boolean, facePx: number): CutoutInput | null {
    if (!lines.face) {
        return null;
    }

    const masks: CutoutInput["masks"] = {};

    for (const mask of lines.masks) {
        masks[mask.method] = mask;
    }

    return {
        hasWindow,
        facePx,
        quality: lines.face.quality,
        agreement: lines.face.agreement,
        masks,
    };
}

/** Reads the faces of a scanned clip, chooses the best frame, cuts the person out of it and judges the result. */
export async function makeCutout(
    facts: FactsFile,
    options: { maxLoad: number; signal?: AbortSignal },
    runScan: typeof runNativeScan = runNativeScan
): Promise<Cutout> {
    const window = windowOf(facts);
    const dir = cutoutDir(facts.movie);
    const scan = {
        ...options,
        movie: facts.movie,
        sensors: ["cutout"] as const,
        webcamBox: window?.box ?? null,
    };
    const nobody: Cutout = {
        verdict: "none",
        method: null,
        path: null,
        atSec: null,
        head: null,
        quality: null,
        reasons: ["No face is in the webcam window."],
    };
    const first = await runScan({ ...scan, cutout: { dir } });
    const readings = first.cutout.readings
        .filter((reading) => !window || (reading.atSec >= window.fromSec && reading.atSec < window.toSec))
        .map((reading) => ({ ...reading, width: reading.box.width }));
    const best = chooseFrame(readings);

    if (!best || frameRank(best) <= 0) {
        return nobody;
    }

    const second = await runScan({ ...scan, cutout: { dir, atSec: best.atSec } });
    const facePx = Math.round(usualWidth(readings) * second.movie.width);
    const input = inputOf(second.cutout, window !== null, facePx);

    if (!input) {
        return nobody;
    }

    const judged = judgeCutout(input);
    const path = second.cutout.masks.find((mask) => mask.method === judged.method)?.path ?? null;
    const { width, height } = second.movie;
    const head = path ? headInBust(best.box, window?.box ?? null, width / height) : null;
    return { ...judged, path, atSec: best.atSec, head, quality: input.quality };
}
