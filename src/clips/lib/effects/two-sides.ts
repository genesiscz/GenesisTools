import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { WHOLE } from "../crop";
import type { Box } from "../facts";
import { cropOf, middleOf, partsOf } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import { CLOSER, closeUp, LIPS } from "./call-faces";
import { sec } from "./make";

const PARAMS = defineParams([
    CLOSER,
    LIPS,
    {
        id: "most",
        label: "How many times it switches",
        kind: "number",
        min: 1,
        max: 20,
        step: 1,
        unit: "count",
        default: null,
        main: true,
        help: "The longest turns stay.",
    },
]);

interface Turn {
    fromSec: number;
    toSec: number;
    face: Box | null;
    /** Where the other picture stands: the place of the camera in this layout, else everything. */
    at: Box;
}

const turns = defineFact<Turn[]>({
    id: "other-speaks",
    phrase: "the other streamer speaks for {hold} s or longer, in a clip of the same moment",
    none: ({ context }) =>
        context.pair
            ? "the other streamer never speaks for long enough"
            : "no clip of another streamer is paired with it",
    numbers: [
        {
            param: {
                id: "hold",
                label: "How long the other one must speak",
                kind: "number",
                min: 0.4,
                max: 6,
                step: 0.1,
                unit: "seconds",
                default: null,
            },
            // A face needs about a second before the viewer knows who it is.
            value: { careful: 2, normal: 1.2, wild: 0.8 },
            loosest: "least",
        },
    ],
    find({ context: { pair, layout } }, read) {
        if (!pair) {
            return [];
        }

        // The other one takes the place of the camera, and the game stays.
        const cuts = pair.turns.flatMap((turn) =>
            layout.flatMap((span) => {
                const fromSec = Math.max(turn.fromSec, span.fromSec, -pair.offsetSec);
                const toSec = Math.min(turn.toSec, span.toSec, pair.other.durationSec - pair.offsetSec);
                const at = partsOf(span).findLast(({ part }) => part === "camera")?.canvas ?? WHOLE;
                return toSec - fromSec >= read("hold") ? [{ fromSec, toSec, face: turn.face, at }] : [];
            })
        );
        return cuts.length > 0
            ? [
                  {
                      fromSec: cuts[0].fromSec,
                      toSec: Math.max(...cuts.map((cut) => cut.toSec)),
                      peakSec: cuts[0].fromSec,
                      score: 1,
                      sure: pair.by === "clock" ? 0.4 : 1,
                      say: "they speak then, and both clips show the same moment",
                      data: cuts,
                  },
              ]
            : [];
    },
});

export class TwoSides extends ClipEffect<typeof PARAMS> {
    readonly id = "two-sides";
    readonly title = "Two sides of one moment";
    readonly about =
        `Cuts to the other streamer while they speak. It needs a second clip: ${toolCommand("clips pair")} <clip> <other clip>.`;
    readonly group = "two-streams";
    readonly size = "star";
    readonly worth = 0.9;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["call-split"] };
    readonly params = PARAMS;
    readonly when = turns;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { context }: Scene): Built | Refused {
        const { pair, canvas } = context;
        const all = turns.of(moment);

        if (!pair || !all) {
            return refuse(
                pair ? "the other streamer does not speak there" : "no clip of another streamer is paired with it"
            );
        }

        const most = own.most ?? all.length;
        const cuts = [...all]
            .sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec))
            .slice(0, most)
            .sort((a, b) => a.fromSec - b.fromSec);
        const ops = cuts.map(
            ({ fromSec, toSec, face, at }): EditOp => ({
                op: "layerAdd",
                kind: "video",
                file: pair.other.movie,
                name: "Other side",
                startUs: Math.round(fromSec * 1e6),
                endUs: Math.round(toSec * 1e6),
                videoStartMs: Math.max(0, Math.round((fromSec + pair.offsetSec + own.lips) * 1000)),
                crop: cropOf({
                    within: closeUp(face, own.closer),
                    aspect: (canvas.width * at.width) / (canvas.height * at.height),
                    centre: face ? middleOf(face) : { x: 0.5, y: 0.5 },
                    source: pair.other,
                }),
                x: sec(at.x + at.width / 2),
                y: sec(at.y + at.height / 2),
                width: at.width,
            })
        );
        const total = cuts.reduce((sum, cut) => sum + cut.toSec - cut.fromSec, 0);
        const times = cuts.length === 1 ? "once" : `${cuts.length} times`;
        return {
            ops,
            does: `Switch to ${pair.other.streamer ?? "the other streamer"} ${times} (${total.toFixed(1)} s in total)`,
            ...(pair.by === "clock"
                ? { note: "Only the clocks place the two clips, so check that the lips fit." }
                : {}),
            fromSec: cuts[0].fromSec,
            toSec: Math.max(...cuts.map((cut) => cut.toSec)),
            values: { most: cuts.length },
        };
    }
}

export const twoSides = new TwoSides();
