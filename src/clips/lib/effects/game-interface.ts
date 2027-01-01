import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { headsIn, isWebcam } from "../layout";
import { median } from "../motion";
import { defineParams, type ValuesOf } from "../params";
import { type TextOp, textRoom } from "../place-text";
import { SAFE_CENTRE_X } from "../safe-zone";
import { foldChat } from "../words";
import { captionsTaken } from "./acting-captions";
import { sec } from "./make";
import { keptInside, TEXT_LOOK_LATER, writeSeries } from "./text-parts";

/** Words that cost a life. Only filler words: nobody loses a life for a name or for what he talks about. */
const COSTS = new Set(["vole", "voe", "kamo", "brasko", "proste", "vlastne", "jakoze", "normalne", "bro", "literally"]);
const MOST_LIVES = 8;
/** A person who fills the picture. A game or a screen has an interface of its own. */
const MIN_FACE_WIDTH = 0.06;
const HIT_SEC = 0.7;
const OVER_SEC = 1.8;
const OVER: Record<string, string> = { cs: "MISE SELHALA", sk: "MISIA ZLYHALA" };
const PLACES = [0.075, 0.12, 0.18, 0.22, 0.61, 0.76, 0.87].map((y) => ({ x: SAFE_CENTRE_X, y }));

const PARAMS = defineParams([
    { id: "word", label: "Which word costs a life", kind: "text", maxChars: 24, default: null, main: true },
    {
        id: "lives",
        label: "How many lives",
        kind: "number",
        min: 1,
        max: 12,
        step: 1,
        unit: "count",
        default: null,
        main: true,
    },
    { id: "end", label: "Words when no life is left", kind: "text", maxChars: 40, default: null, main: true },
    { id: "hits", label: "Show each lost life", kind: "switch", default: true },
    ...TEXT_LOOK_LATER,
]);

type Word = FactOf<"word">;

interface Costly {
    word: string;
    said: Word[];
}

const plain = (text: string) => foldChat(text).replace(/[^\p{L}]/gu, "");
const saidIn = (facts: FactsFile, word: string): Costly => ({
    word,
    said: factsOf(facts, "word")
        .filter((item) => plain(item.text) === plain(word))
        .sort((a, b) => a.fromSec - b.fromSec),
});

/** The filler word that falls most. */
function costly(facts: FactsFile): Costly | undefined {
    return [...COSTS].map((word) => saidIn(facts, word)).sort((a, b) => b.said.length - a.said.length)[0];
}

const isRealLife = (facts: FactsFile) =>
    !factsOf(facts, "webcam-box").some(isWebcam) &&
    median(headsIn(facts, 0, facts.durationSec).map((head) => head.box.width)) >= MIN_FACE_WIDTH;

const fillers = defineFact<Costly>({
    id: "filler-word",
    phrase: "one filler word falls {times} times or more, and there is no game in the picture",
    none: ({ facts }) => {
        const most = costly(facts);
        return !isRealLife(facts)
            ? "a game or a screen has an interface of its own"
            : `the filler word that falls most, "${most?.word}", falls ${most?.said.length ?? 0} times`;
    },
    numbers: [
        {
            param: {
                id: "times",
                label: "How many times the word must fall",
                kind: "number",
                min: 2,
                max: 12,
                step: 1,
                unit: "count",
                default: null,
            },
            value: 4,
            loosest: "least",
        },
    ],
    find({ facts }, read) {
        const found = isRealLife(facts) ? costly(facts) : undefined;
        return found && found.said.length >= read("times")
            ? [
                  {
                      fromSec: 0,
                      toSec: facts.durationSec,
                      peakSec: 0,
                      score: Math.min(1, 0.4 + found.said.length * 0.06),
                      sure: 0.9,
                      say: `it falls ${found.said.length} times in ${Math.round(facts.durationSec)} s and there is no game in the picture`,
                      data: found,
                  },
              ]
            : [];
    },
});

export class GameInterface extends ClipEffect<typeof PARAMS> {
    readonly id = "game-interface";
    readonly title = "Game interface over real life";
    readonly about =
        "A health bar over a clip without a game: each time somebody says the favourite filler word, one life is gone.";
    readonly group = "picture";
    readonly worth = 0.6;
    readonly needs = ["words"] as const;
    // It stands over the whole clip and laughs at the way he talks, so a person or the wild mode asks for it.
    readonly limits = { perClip: { careful: 0, normal: 0, wild: 1 }, apartSec: 0, notWith: ["running-gag"] };
    readonly params = PARAMS;
    readonly when = fillers;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const found = own.word ? saidIn(facts, own.word) : (fillers.of(moment) ?? costly(facts));

        if (!found || found.said.length === 0) {
            return refuse(own.word ? `nobody says "${own.word}" in this clip` : "no filler word falls in this clip");
        }

        const lives = own.lives ?? Math.min(found.said.length, MOST_LIVES);
        const hits = found.said.slice(0, lives);
        const end = own.end ?? OVER[context.language ?? ""] ?? "MISSION FAILED";
        const states = [0, ...hits.map((hit) => hit.fromSec)]
            .map((fromSec, lost) => ({
                lost,
                isOver: lost === lives,
                fromSec,
                toSec:
                    hits[lost]?.fromSec ??
                    Math.min(facts.durationSec, lost === lives ? fromSec + OVER_SEC : facts.durationSec),
            }))
            .filter((state) => state.toSec - state.fromSec > 0.05);
        const bar = (lost: number) => `HP ${"■".repeat(lives - lost)}${"□".repeat(lost)}`;
        const series = writeSeries({
            scene,
            own,
            texts: states.map((state) => ({ text: state.isOver ? end : bar(state.lost), during: state })),
            probe: { text: bar(0), during: { fromSec: 0, toSec: states.at(-1)?.toSec ?? facts.durationSec } },
            sizes: [0.05, 0.042],
            wanted: PLACES[0],
            places: PLACES,
            // A thin bar at the edge may touch the hair, as a small chat message may, and never the face.
            headTop: 0.2,
            animate: { kind: "fade", ms: 100 },
        });

        if ("refused" in series) {
            return series;
        }

        const ops = series.ops.map((op, index) =>
            states[index].isOver
                ? keptInside({ ...op, size: own.size ?? 0.09 }, { x: op.x ?? 0.5, y: op.y ?? 0.5 }, scene)
                : op
        );
        const lost = own.hits ? hitOps(series.ops, states, found.word, scene) : [];
        const more =
            found.said.length > lives ? ` The bar has ${lives} lives, so it is empty before the last ones.` : "";
        return {
            ops: [...ops, ...lost].sort((a, b) => Number(a.from) - Number(b.from)),
            does: `A health bar that loses a life each time somebody says "${found.word}"`,
            ...(fillers.of(moment)
                ? {}
                : { reason: `A health bar that loses a life each time somebody says "${found.word}".` }),
            ...(more ? { note: more.trim() } : {}),
            fromSec: 0,
            toSec: states.at(-1)?.toSec ?? facts.durationSec,
            values: { ...series.values, word: found.word, lives, end },
        };
    }
}

/** "−1" under the bar, where it covers nothing. */
function hitOps(
    bars: readonly TextOp[],
    states: ReadonlyArray<{ fromSec: number; toSec: number; lost: number; isOver: boolean }>,
    word: string,
    { facts, context }: Scene
): TextOp[] {
    const room = textRoom({ facts, context, taken: captionsTaken(facts, context), headTop: 0.2 });
    return bars.flatMap((bar, index) => {
        const { lost, isOver, fromSec, toSec } = states[index];

        if (lost === 0 || isOver) {
            return [];
        }

        const place = { x: bar.x ?? 0.5, y: sec((bar.y ?? 0.5) + 0.045) };
        const hit: TextOp = {
            op: "text",
            from: bar.from,
            to: sec(Math.min(toSec, fromSec + HIT_SEC)),
            text: `−1 "${word}"`,
            size: 0.04,
            look: "plain",
            ...place,
            animate: { kind: "slideUp", ms: 150 },
        };
        return room.zones.some((zone) => room.free(hit, place, { fromSec, toSec }, zone)) ? [hit] : [];
    });
}

export const gameInterface = new GameInterface();
