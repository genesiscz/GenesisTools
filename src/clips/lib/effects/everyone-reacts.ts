import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { UPRIGHT_ONLY } from "../clip-format";
import { defineFact, type Moment, type Scene } from "../conditions";
import { factsOf } from "../facts";
import { cameraIn } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import { bandsOps, CLOSER, coveredBy, LIPS, ownFace } from "./call-faces";
import { portraitFrame } from "./portrait";
import { spanOf } from "./text-parts";

const BEFORE_SEC = 1;
const AFTER_SEC = 3;
const MIN_SEC = 2;
/** Five faces are all that a phone can show in bands. */
const MAX_PEOPLE = 5;

const PARAMS = defineParams([
    {
        id: "people",
        label: "How many faces",
        kind: "number",
        min: 2,
        max: MAX_PEOPLE,
        step: 1,
        unit: "count",
        default: MAX_PEOPLE,
        main: true,
    },
    CLOSER,
    LIPS,
    { id: "when", label: "When it shows", kind: "span", minSec: 0.6, maxSec: 20, default: null },
]);

const peaks = defineFact<number>({
    id: "loudest-moment",
    phrase: "two or more other clips show the same moment, and it is the loudest one or the chat explodes",
    none: ({ context }) =>
        context.pair?.more?.length
            ? "nothing in this clip is loud enough for everybody to react to"
            : "it needs clips of two or more other streamers",
    find({ facts, context: { pair } }) {
        const loudest = factsOf(facts, "loudness").sort((a, b) => b.z - a.z)[0];
        const spike = factsOf(facts, "chat-spike")[0];
        const isLoud = loudest && loudest.z > 1;
        const peakSec = isLoud ? loudest.atSec : spike ? (spike.fromSec + spike.toSec) / 2 : null;
        return peakSec !== null && pair?.more?.length
            ? [
                  {
                      fromSec: Math.max(0, peakSec - BEFORE_SEC),
                      toSec: Math.min(facts.durationSec, peakSec + AFTER_SEC),
                      peakSec,
                      score: isLoud ? Math.min(1, 0.6 + loudest.z / 12) : 0.7,
                      sure: 0.9,
                      say: `${isLoud ? "it is the loudest moment" : "the chat explodes there"} (${peakSec.toFixed(1)} s)`,
                      data: peakSec,
                  },
              ]
            : [];
    },
});

export class EveryoneReacts extends ClipEffect<typeof PARAMS> {
    readonly id = "everyone-reacts";
    readonly title = "Everyone reacts";
    readonly about =
        `Shows every streamer's face at the same second. It needs two or more other clips: ${toolCommand("clips pair")} <clip> <other> <other>.`;
    readonly group = "two-streams";
    readonly size = "star";
    readonly worth = 0.85;
    readonly formats = UPRIGHT_ONLY;
    readonly offAtFirst = true;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["call-split"] };
    readonly params = PARAMS;
    readonly when = peaks;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const { pair } = context;
        const at = moment.peakSec;
        const wanted = spanOf(own.when, {
            fromSec: Math.max(0, at - BEFORE_SEC),
            toSec: Math.min(facts.durationSec, at + AFTER_SEC),
        });
        const others = (pair ? [pair, ...(pair.more ?? [])] : [])
            .filter((other) => {
                const covered = coveredBy(other, facts.durationSec);
                return covered.fromSec <= wanted.fromSec && covered.toSec >= wanted.toSec;
            })
            .slice(0, own.people - 1);

        if (others.length < Math.min(2, own.people - 1)) {
            return refuse("fewer than two other clips show that second");
        }

        if (wanted.toSec - wanted.fromSec < (own.when ? 0.3 : MIN_SEC)) {
            return refuse("the clip ends too soon after that second");
        }

        const share = 1 / (others.length + 1);
        const mine = ownFace(facts, context, wanted.fromSec, wanted.toSec);
        const stacked = context.layout.some((span) => cameraIn(span) !== null);
        const ops = bandsOps({
            context,
            ...wanted,
            closer: own.closer,
            lips: own.lips,
            bands: [
                { name: "Everyone reacts: me", share, face: mine, window: stacked },
                ...others.map((other, index) => ({
                    name: `Everyone reacts: ${index + 2}`,
                    share,
                    face: other.turns.find((turn) => turn.face)?.face ?? null,
                    window: false,
                    other: { pair: other, fromSec: wanted.fromSec },
                })),
            ],
        });
        const names = others.map((other) => other.other.streamer ?? "another streamer").join(", ");
        return {
            ops: [portraitFrame(), ...ops],
            does: `Show ${others.length + 1} faces at one second, with ${names}`,
            fromSec: wanted.fromSec,
            toSec: wanted.toSec,
            values: { people: others.length + 1, when: { fromSec: wanted.fromSec, toSec: wanted.toSec } },
        };
    }
}

export const everyoneReacts = new EveryoneReacts();
