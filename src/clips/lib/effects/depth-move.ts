import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, any, type Moment, reaction, type Scene, signal } from "../conditions";
import { steadyMatte } from "../matte";
import { defineParams, type ValuesOf } from "../params";
import { faceAt, personLayer, steadyAt } from "./cut-out";
import { HOLD, mayStop } from "./freeze-frame";
import { sec } from "./make";

/** The mask has to hold around the frame too: a frame in the middle of a flicker is a bad one to stop on. */
const AROUND_SEC = 0.15;
/** One frame of a 30 fps movie. At the slowest speed of the editor it stands for 1.7 seconds. */
const FRAME_SEC = 1 / 30;
const SLOWEST = 0.02;

const PARAMS = defineParams([
    { ...HOLD, max: 1.6, default: 1.6 },
    { id: "target", label: "What the camera moves to", kind: "place", default: null, main: true },
]);

/** A still picture needs a moment that can stand alone: the look after a sentence, or the peak of a reaction. */
export class DepthMove extends ClipEffect<typeof PARAMS> {
    readonly id = "depth-move";
    readonly title = "Depth move";
    readonly about =
        `The picture stops, and the person comes nearer than the room behind them. It needs the cut-out: ${toolCommand("clips scan")} --matte.`;
    readonly group = "picture";
    readonly size = "large";
    readonly worth = 0.75;
    readonly needs = ["face", "cut-out"] as const;
    // It is the loudest of the camera moves, so it waits for a clip that wants many of them.
    readonly limits = {
        perClip: { careful: 0, normal: 0, wild: 1 },
        apartSec: 0,
        notWith: ["cut-out", "freeze-frame"],
    };
    readonly params = PARAMS;
    readonly when = all(any(signal("pause").over(0.5).lasting(1.8), reaction(0.1)), ...mayStop, steadyAt(AROUND_SEC));

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts } = scene;
        const from = Math.round((moment.peakSec + 0.2) * 30) / 30 + 0.0002;
        const to = from + FRAME_SEC;
        const steady = steadyMatte(facts, from - 0.05, to + 0.05);

        if (!steady || to + 0.3 > facts.durationSec) {
            return refuse(steady ? "the clip ends there" : "the cut-out of the person does not hold still there");
        }

        const target = own.target ?? faceAt(scene, from);
        const place = { x: sec(Math.min(1, target.x)), y: sec(Math.min(1, target.y)) };
        return {
            ops: [
                {
                    op: "speed",
                    from: Math.round(from * 1e6) / 1e6,
                    to: Math.round(to * 1e6) / 1e6,
                    factor: Math.max(SLOWEST, Math.round((FRAME_SEC / own.hold) * 1e5) / 1e5),
                },
                personLayer(from, to, { name: "Depth move", look: "depth", ...place }),
            ],
            does: `Stop the picture at ${clockAt(from)} for ${own.hold} s while the camera moves towards the person and the room stays behind`,
            fromSec: from,
            toSec: from + 0.4,
            quality: 0.85 + 0.15 * steady.score,
            values: { target: place },
        };
    }
}

export const depthMove = new DepthMove();
