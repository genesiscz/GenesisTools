/**
 * The person cut out of one still, for the card of a clip. The native sensor "cutout" reads the faces of the frames and
 * measures the masks; the choice of the frame, of the mask and of "may a person see it" is here, so it can be tested.
 */

/** One sampled frame's main face inside the webcam window. */
export interface CutoutReading {
    atSec: number;
    /** Share of the picture's width. */
    width: number;
    /** Vision's face capture quality, 0..1. */
    quality: number;
    /** Variance of the Laplacian of the face at 96x96. */
    sharpness: number;
    /** Mean change of the face against the frame before, 0..255; null without one. */
    motion: number | null;
    /** Height over width of the more closed eye; about 0.1 is closed. */
    eyesOpen: number | null;
}

export const CUTOUT_METHODS = ["balanced", "subject"] as const;
export type CutoutMethod = (typeof CUTOUT_METHODS)[number];

/** What one mask says about itself inside the card's cut. Shares are 0..1; softness is in pixels of the source. */
export interface MaskMeasures {
    cover: number;
    softness: number;
    faceCovered: number;
    topTouch: number;
    sideTouch: number;
    /** The smallest share of common area with the masks a quarter second before and after; null without them. */
    neighbour: number | null;
}

export interface CutoutInput {
    /** The webcam window was found. Without it a small face is usually a face of the game. */
    hasWindow: boolean;
    /** Width of the face in pixels of the source. */
    facePx: number;
    /** The face's quality in the chosen frame. */
    quality: number;
    masks: Partial<Record<CutoutMethod, MaskMeasures | null>>;
    /** Common area of the two masks, over their joined area. */
    agreement: number | null;
}

export type CutoutVerdict = "show" | "poor" | "none";

export interface CutoutJudgement {
    /** show: put it on the card; poor and none: the card shows the plain picture of the clip instead. */
    verdict: CutoutVerdict;
    method: CutoutMethod | null;
    /** Why it is not shown, each a sentence for a person. */
    reasons: string[];
}

/** A face this wide in a picture without a webcam window belongs to a person, not to a character in the game. */
const SMALL_FACE_PX = 90;
/** A mask with more cover than this took the whole window with it. */
const MOST_COVER = 0.85;
const LEAST_COVER = 0.1;
const LEAST_FACE = 0.8;
/** The two models agree this much on a clear person against a clear background. */
const LEAST_AGREEMENT = 0.9;
const LEAST_NEIGHBOUR = 0.75;
/** The soft edge of the plain person mask, in source pixels, past which the outline is a haze. */
const MOST_HAZE_PX = 14;
const LEAST_QUALITY = 0.15;
/** A head that runs into the window's upper edge, or a side, ends in a straight line on the card. */
const MOST_TOP_TOUCH = 0.3;
const MOST_SIDE_TOUCH = 0.6;

/** A frame whose face is large, sharp, still and open-eyed. */
export function frameRank(reading: CutoutReading): number {
    const still = 1 / (1 + (reading.motion ?? 8) / 12);
    const eyes = reading.eyesOpen === null ? 0.5 : Math.min(1, Math.max(0, (reading.eyesOpen - 0.1) / 0.15));
    return (
        (0.3 + reading.quality) *
        Math.min(1, reading.sharpness / 300) *
        (0.4 + 0.6 * still) *
        (0.5 + 0.5 * eyes) *
        Math.sqrt(reading.width)
    );
}

export function chooseFrame<R extends CutoutReading>(readings: readonly R[]): R | null {
    let best: R | null = null;

    for (const reading of readings) {
        if (best === null || frameRank(reading) > frameRank(best)) {
            best = reading;
        }
    }

    return best;
}

function hasPerson(mask: MaskMeasures | null | undefined): mask is MaskMeasures {
    return !!mask && mask.faceCovered >= LEAST_FACE && mask.cover >= LEAST_COVER && mask.cover <= MOST_COVER;
}

/**
 * The subject mask has the finer edge and is the only one that sees a drawn figure; it fails by taking the whole window
 * or by finding nothing, and then the person mask stands in.
 */
export function chooseMask(masks: CutoutInput["masks"]): CutoutMethod | null {
    if (hasPerson(masks.subject)) {
        return "subject";
    }

    return hasPerson(masks.balanced) ? "balanced" : null;
}

export function judgeCutout(input: CutoutInput): CutoutJudgement {
    const method = chooseMask(input.masks);
    const mask = method ? input.masks[method] : null;

    if (!method || !mask) {
        return { verdict: "none", method: null, reasons: ["Nobody could be cut out of the picture."] };
    }

    if (!input.hasWindow && input.facePx < SMALL_FACE_PX) {
        return {
            verdict: "none",
            method,
            reasons: ["There is no webcam window and the face is small, so it may be a face of the game."],
        };
    }

    const reasons: string[] = [];
    const plain = input.masks.balanced;
    // A drawn figure has no person mask at all, so there is nothing to compare with.
    const seen = !!plain && plain.cover >= LEAST_COVER;

    if (seen && input.agreement !== null && input.agreement < LEAST_AGREEMENT) {
        reasons.push("The two models do not agree on where the person ends.");
    }

    if (seen && plain.softness > MOST_HAZE_PX) {
        reasons.push("The outline of the person is a haze.");
    }

    if (mask.neighbour !== null && mask.neighbour < LEAST_NEIGHBOUR) {
        reasons.push("The cut changes much from one frame to the next.");
    }

    if (input.quality < LEAST_QUALITY) {
        reasons.push("The face is blurred or badly lit.");
    }

    if (mask.topTouch > MOST_TOP_TOUCH || mask.sideTouch > MOST_SIDE_TOUCH) {
        reasons.push("The webcam window cuts the person, so the card would show a straight edge.");
    }

    return { verdict: reasons.length > 0 ? "poor" : "show", method, reasons };
}
