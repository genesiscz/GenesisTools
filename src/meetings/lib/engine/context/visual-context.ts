import { rectInside } from "@genesiscz/utils/image/mark-layout";
import { type PixelBox, pixelBox } from "@genesiscz/utils/macos/ocr-boxes";
import type { TimedScreenText } from "../../screen-timeline";
import type { MeetingContextResult } from "./observations";

type FrameSource = Pick<
    TimedScreenText,
    "frame" | "frameOrigin" | "displayId" | "layoutEpoch" | "capturedAt" | "atSec"
>;

/** One approved, already decoded crop of a retained frame, at its original pixel scale. */
export interface TargetedVisualCrop {
    source: FrameSource & { clockUncertaintySec: number | null };
    frameSize: { width: number; height: number };
    /** A frame-relative rectangle with a top-left origin. */
    region: PixelBox;
    /** A marker palette and stroke width supplied by the crop's caller. */
    highlightRgb: readonly [number, number, number];
    borderPx: number;
    rgba: Uint8Array;
}

export interface VisualContextRequest {
    context: Pick<MeetingContextResult, "observations">;
    observation: TimedScreenText;
    window: { fromSec: number; toSec: number };
    /** Region selected for this investigation before comparing the two readings. */
    region?: PixelBox;
    crop?: TargetedVisualCrop;
}

type UnavailableReason =
    | "missing-crop"
    | "missing-source"
    | "source-mismatch"
    | "clock-unavailable"
    | "outside-window"
    | "missing-region"
    | "region-mismatch"
    | "invalid-pixels";

interface VisualFinding extends FrameSource {
    kind: "highlight" | "no-highlight";
    observationGroup: string;
    region: PixelBox;
    weakestEdge: number;
    interiorCoverage: number;
}

export interface VisualContextComparison {
    textOnly?: TimedScreenText;
    visual: VisualFinding | { kind: "unavailable"; reason: UnavailableReason };
    /** Captions, indicators and markers of this interface share an origin. */
    additionalPlatformVotes: 0;
}

const MAX_REGION_PIXELS = 16_384;
const MAX_EVENT_SEC = 2;
const COLOR_TOLERANCE = 12;
const MIN_EDGE_COVERAGE = 0.8;
const MAX_INTERIOR_COVERAGE = 0.15;

function frameSource({ frame, frameOrigin, displayId, layoutEpoch, capturedAt, atSec }: FrameSource): FrameSource {
    return { frame, frameOrigin, displayId, layoutEpoch, capturedAt, atSec };
}

function verifiedClock(value: number | null): value is number {
    return value !== null && Number.isFinite(value) && value >= 0;
}

function validBox({ x, y, width, height }: PixelBox): boolean {
    return [x, y, width, height].every(Number.isSafeInteger) && x >= 0 && y >= 0 && width > 0 && height > 0;
}

const asRect = ({ x, y, width, height }: PixelBox) => ({ x, y, w: width, h: height });

function hasExpectedRegion(crop: TargetedVisualCrop, region: PixelBox, observation: TimedScreenText): boolean {
    const frame = { x: 0, y: 0, ...crop.frameSize };
    if (!Bun.deepEquals(crop.region, region) || !validBox(region) || !validBox(frame)) {
        return false;
    }

    const anchor = pixelBox(observation.bounds, crop.frameSize);
    return validBox(anchor) && rectInside(asRect(region), asRect(frame)) && rectInside(asRect(anchor), asRect(region));
}

function usablePixels(crop: TargetedVisualCrop): boolean {
    const { width, height } = crop.region;
    const area = width * height;
    return (
        area <= MAX_REGION_PIXELS &&
        Number.isSafeInteger(crop.borderPx) &&
        crop.borderPx > 0 &&
        crop.borderPx * 4 <= Math.min(height, width) &&
        crop.highlightRgb.length === 3 &&
        crop.highlightRgb.every((value) => Number.isInteger(value) && value >= 0 && value <= 255) &&
        crop.rgba instanceof Uint8Array &&
        crop.rgba.buffer instanceof ArrayBuffer &&
        crop.rgba.byteLength === area * 4
    );
}

function borderCoverage(crop: TargetedVisualCrop): Pick<VisualFinding, "weakestEdge" | "interiorCoverage"> {
    const { width, height } = crop.region;
    const {
        rgba,
        borderPx: band,
        highlightRgb: [r, g, b],
    } = crop;
    let top = 0;
    let bottom = 0;
    let left = 0;
    let right = 0;
    let inside = 0;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const index = (y * width + x) * 4;
            if (
                rgba[index + 3] !== 255 ||
                Math.abs(rgba[index]! - r) > COLOR_TOLERANCE ||
                Math.abs(rgba[index + 1]! - g) > COLOR_TOLERANCE ||
                Math.abs(rgba[index + 2]! - b) > COLOR_TOLERANCE
            ) {
                continue;
            }

            if (y < band) {
                top++;
            } else if (y >= height - band) {
                bottom++;
            } else if (x < band) {
                left++;
            } else if (x >= width - band) {
                right++;
            } else {
                inside++;
            }
        }
    }

    const interiorHeight = height - 2 * band;
    return {
        weakestEdge: Math.min(
            top / (band * width),
            bottom / (band * width),
            left / (band * interiorHeight),
            right / (band * interiorHeight)
        ),
        interiorCoverage: inside / (interiorHeight * (width - 2 * band)),
    };
}

/** Compare one selected OCR region with one crop. A positive result describes marker-colored geometry only. */
export function compareVisualContext(input: VisualContextRequest): VisualContextComparison {
    const { crop, region, window } = input;
    const textOnly = input.context.observations.ocr.find((item) => Bun.deepEquals(item, input.observation));
    const unavailable = (reason: UnavailableReason): VisualContextComparison => ({
        ...(textOnly ? { textOnly } : {}),
        visual: { kind: "unavailable", reason },
        additionalPlatformVotes: 0,
    });
    if (!textOnly?.frameOrigin) {
        return unavailable("missing-source");
    }

    if (!crop) {
        return unavailable("missing-crop");
    }

    const source = frameSource(textOnly);
    if (!Bun.deepEquals(source, frameSource(crop.source))) {
        return unavailable("source-mismatch");
    }

    if (
        !verifiedClock(textOnly.clockUncertaintySec) ||
        !verifiedClock(crop.source.clockUncertaintySec) ||
        !Number.isFinite(Date.parse(source.capturedAt)) ||
        !Number.isFinite(source.atSec)
    ) {
        return unavailable("clock-unavailable");
    }

    const uncertainty = textOnly.clockUncertaintySec + crop.source.clockUncertaintySec;
    const { fromSec, toSec } = window;
    if (
        !Number.isFinite(fromSec) ||
        !Number.isFinite(toSec) ||
        toSec <= fromSec ||
        toSec - fromSec > MAX_EVENT_SEC ||
        source.atSec - uncertainty < fromSec ||
        source.atSec + uncertainty >= toSec
    ) {
        return unavailable("outside-window");
    }

    if (!region) {
        return unavailable("missing-region");
    }

    if (!hasExpectedRegion(crop, region, textOnly)) {
        return unavailable("region-mismatch");
    }

    if (!usablePixels(crop)) {
        return unavailable("invalid-pixels");
    }

    const coverage = borderCoverage(crop);
    return {
        textOnly,
        visual: {
            kind:
                coverage.weakestEdge >= MIN_EDGE_COVERAGE && coverage.interiorCoverage <= MAX_INTERIOR_COVERAGE
                    ? "highlight"
                    : "no-highlight",
            ...source,
            observationGroup: textOnly.observationGroup,
            region: { ...region },
            ...coverage,
        },
        additionalPlatformVotes: 0,
    };
}
