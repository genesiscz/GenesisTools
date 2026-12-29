import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { UPRIGHT_ONLY } from "../clip-format";
import { defineFact, type Moment, type Scene } from "../conditions";
import { cameraIn } from "../layout";
import type { Paired } from "../pair";
import { defineParams, type ValuesOf } from "../params";
import { bandsOps, CLOSER, coveredBy, LIPS, ownFace } from "./call-faces";
import { portraitFrame } from "./portrait";
import { spanOf } from "./text-parts";

const MIN_CALL_SEC = 3;

const PARAMS = defineParams([
    {
        id: "speaker",
        label: "Height of the one who speaks",
        kind: "number",
        min: 0.5,
        max: 0.8,
        step: 0.01,
        unit: "percent",
        default: 0.6,
        main: true,
    },
    CLOSER,
    LIPS,
    {
        id: "hold",
        label: "Shortest time between two changes",
        kind: "number",
        min: 0.6,
        max: 8,
        step: 0.1,
        unit: "seconds",
        default: 1.2,
    },
    { id: "swap", label: "The other one stands above", kind: "switch", default: false },
    { id: "when", label: "When it shows", kind: "span", minSec: 1, maxSec: 600, default: null },
]);

const call = defineFact<Paired>({
    id: "both-in-a-call",
    phrase: "two streamers talk to each other for 3 s or longer, and both clips show the same moment",
    none: ({ context }) =>
        context.pair
            ? "the other streamer does not speak in this clip"
            : "no clip of another streamer is paired with it",
    find({ facts, context: { pair } }) {
        if (!pair || pair.turns.length === 0) {
            return [];
        }

        const whole = coveredBy(pair, facts.durationSec);
        const count = pair.turns.length;
        return whole.toSec - whole.fromSec >= MIN_CALL_SEC
            ? [
                  {
                      ...whole,
                      peakSec: whole.fromSec,
                      score: 0.85,
                      sure: pair.by === "clock" ? 0.4 : 1,
                      say: `the other one speaks ${count} time${count === 1 ? "" : "s"}`,
                      data: pair,
                  },
              ]
            : [];
    },
});

export class CallSplit extends ClipEffect<typeof PARAMS> {
    readonly id = "call-split";
    readonly title = "Call split";
    readonly about =
        `Two faces above each other, the one who speaks larger. It needs a second clip: ${toolCommand("clips pair")} <clip> <other clip>.`;
    readonly group = "two-streams";
    readonly size = "star";
    readonly worth = 0.85;
    readonly formats = UPRIGHT_ONLY;
    readonly offAtFirst = true;
    readonly whyOff = "It hides the game for the whole call. Nobody has checked it on real clips yet.";
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["two-sides"] };
    readonly params = PARAMS;
    readonly when = call;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const { pair } = context;

        if (!pair) {
            return refuse("no clip of another streamer is paired with it");
        }

        const covered = coveredBy(pair, facts.durationSec);
        const asked = spanOf(own.when, covered);
        const whole = {
            fromSec: Math.max(covered.fromSec, asked.fromSec),
            toSec: Math.min(covered.toSec, asked.toSec),
        };

        if (whole.toSec - whole.fromSec < 0.5) {
            return refuse("the other clip does not show that part");
        }

        // The picture stays with one speaker until the other has spoken for long enough to be worth a change.
        const marks = [whole.fromSec];
        const turns = pair.turns.filter((turn) => turn.toSec > whole.fromSec && turn.fromSec < whole.toSec);

        for (const turn of turns) {
            for (const edge of [turn.fromSec, turn.toSec]) {
                if (edge - marks[marks.length - 1] >= own.hold && whole.toSec - edge >= own.hold) {
                    marks.push(edge);
                }
            }
        }

        marks.push(whole.toSec);
        const mine = ownFace(facts, context, whole.fromSec, whole.toSec);
        const stacked = context.layout.some((span) => cameraIn(span) !== null);
        const parts = marks.slice(0, -1).map((fromSec, index) => ({ fromSec, toSec: marks[index + 1] }));
        const theyLead = ({ fromSec, toSec }: (typeof parts)[number]) =>
            turns.reduce(
                (sum, turn) => sum + Math.max(0, Math.min(turn.toSec, toSec) - Math.max(turn.fromSec, fromSec)),
                0
            ) >
            (toSec - fromSec) / 2;
        const ops = parts.flatMap((part) => {
            const theirs = theyLead(part) ? own.speaker : 1 - own.speaker;
            const face = turns.find((turn) => turn.face)?.face ?? null;
            const bands = [
                { name: "Call split: me", share: 1 - theirs, face: mine, window: stacked },
                {
                    name: "Call split: other",
                    share: theirs,
                    face,
                    window: false,
                    other: { pair, fromSec: part.fromSec },
                },
            ];
            return bandsOps({
                context,
                ...part,
                closer: own.closer,
                lips: own.lips,
                bands: own.swap ? bands.reverse() : bands,
            });
        });
        return {
            ops: [portraitFrame(), ...ops],
            does: `Both faces with ${pair.other.streamer ?? "the other streamer"}, the speaker larger`,
            ...(pair.by === "clock"
                ? { note: "Only the clocks place the two clips, so check that the lips fit." }
                : {}),
            ...(call.of(moment) ? {} : { reason: "Both faces above each other, the speaker larger." }),
            ...whole,
            values: { when: whole },
        };
    }
}

export const callSplit = new CallSplit();
