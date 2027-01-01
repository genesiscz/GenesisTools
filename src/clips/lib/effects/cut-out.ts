import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, itIsHim, type Moment, rule, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import { headNear, layoutAt, middleOf, onCanvas } from "../layout";
import { steadyMatte } from "../matte";
import { defineParams, type ValuesOf } from "../params";
import { faceOfShock, HOLD, mayStop } from "./freeze-frame";
import { frozenFrame, sec } from "./make";
import { TEXT_LOOK_LATER, WORDS, writeText } from "./text-parts";

/** The mask has to hold around the frame too: a frame in the middle of a flicker is a bad one to stop on. */
const AROUND_SEC = 0.2;

const PARAMS = defineParams([
    HOLD,
    { ...WORDS, label: "Words beside him" },
    ...TEXT_LOOK_LATER.map((param) => ({ ...param, after: "text" })),
]);

/** The cut-out of the person holds still around a moment. */
export const steadyAt = (aroundSec: number) =>
    rule("the cut-out of the person holds still there", ({ peakSec }, { facts }) =>
        holds(facts, peakSec, aroundSec) ? null : "the cut-out of the person flickers there"
    );

const holds = (facts: FactsFile, atSec: number, aroundSec: number) =>
    steadyMatte(facts, atSec + 0.1 - aroundSec, atSec + 0.12 + aroundSec);

/** The movie once more over itself, with only the person of it. */
export const personLayer = (from: number, to: number, more: Partial<Extract<EditOp, { op: "layerAdd" }>>): EditOp => ({
    op: "layerAdd",
    kind: "video",
    source: "movie",
    behind: "person",
    startUs: Math.floor(from * 1e6),
    endUs: Math.ceil(to * 1e6),
    x: 0.5,
    y: 0.5,
    width: 1,
    ...more,
});

export class CutOut extends ClipEffect<typeof PARAMS> {
    readonly id = "cut-out";
    readonly title = "The person cut out";
    readonly about =
        `The picture stops on a reaction, the background goes grey and the person stays in colour. It needs the cut-out: ${toolCommand("clips scan")} --matte.`;
    readonly group = "picture";
    readonly size = "large";
    readonly worth = 0.9;
    readonly needs = ["face", "cut-out"] as const;
    readonly limits = {
        perClip: { careful: 0, normal: 1, wild: 1 },
        apartSec: 0,
        notWith: ["freeze-frame", "depth-move"],
    };
    readonly params = PARAMS;
    readonly when = all(faceOfShock, itIsHim, ...mayStop, steadyAt(AROUND_SEC));

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts } = scene;
        const frame = frozenFrame(moment.peakSec + 0.1, own.hold);
        const steady = steadyMatte(facts, frame.from - 0.05, frame.to + 0.05);

        if (!steady || frame.to + 0.3 > facts.durationSec) {
            return refuse(steady ? "the clip ends there" : "the cut-out of the person does not hold still there");
        }

        const during = { fromSec: sec(frame.from - 0.15), toSec: sec(frame.from + 0.4) };
        const written =
            own.text &&
            writeText({
                scene,
                own,
                text: own.text,
                during,
                sizes: [0.1, 0.08],
                wanted: { x: 0.5, y: 0.6 },
                insists: true,
            });
        const text = written && !("refused" in written) ? written : null;
        return {
            ops: [frame.op, personLayer(frame.from, frame.to, { name: "Cut out" }), ...(text ? [text.op] : [])],
            does: `Stop the picture for ${own.hold} s at ${clockAt(frame.from)} with the background grey and the person in colour`,
            fromSec: frame.from,
            toSec: frame.from + 0.4,
            quality: 0.85 + 0.15 * steady.score,
            values: { ...text?.values },
        };
    }
}

export const cutOut = new CutOut();

/** Where the face stands in the finished picture at a moment; the middle when nobody was seen. */
export function faceAt({ facts, context }: Scene, atSec: number): { x: number; y: number } {
    const head = headNear(facts, atSec);
    return head
        ? middleOf(onCanvas({ ...context, box: head.box, span: layoutAt(context.layout, atSec) }))
        : { x: 0.5, y: 0.5 };
}
