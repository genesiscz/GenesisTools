import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import type { Box } from "../../facts";
import type { ClipLook } from "../../look";
import type { ParamValues } from "../../params";
import type { PartBoxes } from "../../scenes/layouts";

/** stops: nobody should post it like this. fix: a viewer notices it. taste: a person can see it another way. */
export const WEIGHTS = ["stops", "fix", "taste"] as const;
export type Weight = (typeof WEIGHTS)[number];

/** A change that answers a finding: operations of the editor, a big switch, a control of an effect, or other boxes. */
export interface Repair {
    /** What it does, in words: "moves the text up to 24% of the height". */
    say: string;
    ops?: EditOp[];
    look?: Partial<ClipLook>;
    tune?: { effect: string; values: ParamValues };
    /** Other boxes for the parts of the picture, only from one second of the clip to another. */
    parts?: { from: number; to: number; boxes: PartBoxes };
}

export interface Finding {
    /** Which rule found it: "text-over-face". */
    rule: string;
    /** The second of the result where it is seen best. */
    playsSec: number;
    /** Until when, when it lasts. */
    toPlaysSec?: number;
    /** What a viewer sees, in one sentence. */
    sees: string;
    weight: Weight;
    /** What it is about, 0..1 of the finished picture. */
    marks?: Box[];
    /** What to do when no change can be made by the tool. */
    advice?: string;
    repair?: Repair;
}
