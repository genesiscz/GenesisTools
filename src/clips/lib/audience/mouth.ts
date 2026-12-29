import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { sec } from "../effects/make";
import type { Box, FactsFile } from "../facts";
import { clamp, headNear, headsIn } from "../layout";
import type { Span } from "./cover";

/** Where the mouth is while a word is said, in the picture of the stream. */
export interface MouthKey {
    atSec: number;
    box: Box;
}

/** Heads further away than this from the word say nothing about it. */
const NEAR_SEC = 0.3;
const AROUND_SEC = 0.2;
/** A bar over the mouth: a share of the face. The scan boxes a face from the brows to the chin, so the mouth is at 0.77 of it. */
const BAR = { width: 0.9, height: 0.26, at: 0.77 };
export const MOUTH_OF_FACE = BAR.width;

/** Undefined: no face is seen there, so nobody knows where his mouth is. */
export function mouthDuring(facts: FactsFile, span: Span, times: number): MouthKey[] | undefined {
    const near = headNear(facts, (span.fromSec + span.toSec) / 2, NEAR_SEC);

    if (!near) {
        return undefined;
    }

    const keys = headsIn(facts, span.fromSec - AROUND_SEC, span.toSec + AROUND_SEC)
        .filter(
            ({ box }) => Math.abs(box.x - near.box.x) < near.box.width && Math.abs(box.y - near.box.y) < near.box.height
        )
        .map(({ atSec, box }): MouthKey => {
            const width = Math.min(1, box.width * BAR.width * times);
            const height = Math.min(1, box.height * BAR.height * times);
            return {
                atSec: sec(clamp(atSec, span.fromSec, span.toSec)),
                box: {
                    x: sec(clamp(box.x + (box.width - width) / 2, 0, 1 - width)),
                    y: sec(clamp(box.y + box.height * BAR.at - height / 2, 0, 1 - height)),
                    width: sec(width),
                    height: sec(height),
                },
            };
        });
    const path = keys.filter((key, index) => key.atSec !== keys[index + 1]?.atSec);
    // The nearest reading of the face can lie outside a very short word.
    return path.length > 0 ? path : undefined;
}

/** A part of the stream's picture that is hidden and goes with the mouth. */
export function hiddenMouth(
    path: readonly MouthKey[],
    span: Span,
    { style, label }: { style: "black" | "pixelate"; label: string }
): EditOp[] {
    const track = path.map(({ atSec, box }) => ({ at: atSec, ...box }));
    return [
        {
            op: "redact",
            from: sec(span.fromSec),
            to: sec(span.toSec),
            rect: path[0].box,
            style,
            label,
            ...(track.length > 1 ? { track } : {}),
        },
    ];
}
