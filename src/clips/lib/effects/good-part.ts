import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { shapeOf } from "../clip-shape";
import { clockAt } from "../clock-text";
import { defineFact, itHappened, type Moment, type Scene } from "../conditions";
import { type SignalId, signalSource } from "../conditions/signal-adapters";
import { type FactsFile, factsOf } from "../facts";
import { gameEnds } from "../games/said";
import { GOOD_PART, inMode, STRONG } from "../modes";
import { movesBetween } from "../motion";
import { defineParams, type ValuesOf } from "../params";
import { sec } from "./make";

const PARAMS = defineParams([
    {
        id: "lead",
        label: "Seconds before it happens",
        kind: "number",
        min: 0,
        max: 30,
        step: 0.5,
        unit: "seconds",
        default: null,
        main: true,
    },
    {
        id: "tail",
        label: "Seconds after the last laugh",
        kind: "number",
        min: 0,
        max: 30,
        step: 0.5,
        unit: "seconds",
        default: null,
        main: true,
    },
]);

/** What keeps a second in the clip, and how strong it has to be. */
const REACTS: ReadonlyArray<{ id: SignalId; over: number }> = [
    { id: "laugh", over: 0.3 },
    { id: "scream", over: 0.4 },
    { id: "shout", over: 0.5 },
    { id: "smile", over: 0.4 },
    { id: "hand-face", over: 0.5 },
];
/** Several signs at once somewhere else are a second moment, and then the clip has two. */
const SECOND_OVER = 0.5;
/** One reaction goes on while its parts follow each other this fast. */
const GAP_SEC = 2.5;
/** What he says right after it belongs to it. */
const SAYS_ON_SEC = 1;
/** He laughs about it once more. Later than this it is about something else. */
const AGAIN_SEC = 10;
/** So many words are a story, and a story is not cut. */
const STORY_WORDS = 6;
/** A cut looks for the quietest place this far around it. */
const QUIET_SEC = { before: 1.2, after: 0.4 };

interface Part {
    fromSec: number;
    toSec: number;
}
interface Kept extends Part {
    /** What goes from the middle of it. */
    holes: Part[];
}

/** The voice is this far below its usual level where nobody speaks. */
const SILENT_Z = -1.5;
/** A menu or a page: 0 to 1 of 255 points change. */
const STILL = 2;
const HOLE_ROOM_SEC = 0.3;
/** Whoever sits there with a hand on his face is no hole, also when he says nothing. */
const SEEN: readonly SignalId[] = ["laugh", "smile", "hand-face", "arms-up", "scream", "shout", "shoulder-shake"];

/** The stretches in which the game stands still, nobody speaks and he shows nothing. */
function holesIn(facts: FactsFile, { fromSec, toSec }: Part, leastSec: number): Part[] {
    const seen = SEEN.flatMap((id) => signalSource(id).spans(facts)).filter((span) => span.score >= 0.3);
    const isHole = (atSec: number, z: number) => {
        const moves = movesBetween(facts, atSec - 0.5, atSec + 0.5);
        return (
            z <= SILENT_Z &&
            moves !== null &&
            moves < STILL &&
            !seen.some((span) => span.fromSec <= atSec && span.toSec >= atSec)
        );
    };
    const runs: Part[] = [];

    for (const { atSec, z } of factsOf(facts, "loudness")) {
        const last = runs.at(-1);

        if (atSec <= fromSec || atSec >= toSec || !isHole(atSec, z)) {
            continue;
        }

        if (last && atSec - last.toSec <= 0.55) {
            last.toSec = atSec;
        } else {
            runs.push({ fromSec: atSec, toSec: atSec });
        }
    }

    return runs
        .map((run) => ({ fromSec: run.fromSec + HOLE_ROOM_SEC, toSec: run.toSec - HOLE_ROOM_SEC }))
        .filter((run) => run.toSec - run.fromSec >= leastSec - 2 * HOLE_ROOM_SEC);
}

/** What is left of a stretch when the best moment must stay whole. */
function outside(hole: Part, keep: Part): Part[] {
    return [
        { fromSec: hole.fromSec, toSec: Math.min(hole.toSec, keep.fromSec) },
        { fromSec: Math.max(hole.fromSec, keep.toSec), toSec: hole.toSec },
    ].filter((part) => part.toSec > part.fromSec);
}

const reactions = (facts: FactsFile): Part[] =>
    REACTS.flatMap(({ id, over }) =>
        signalSource(id)
            .spans(facts)
            .filter((span) => span.score >= over)
    ).sort((a, b) => a.fromSec - b.fromSec);

const wordsBetween = (facts: FactsFile, fromSec: number, toSec: number) =>
    factsOf(facts, "word").filter((word) => word.fromSec >= fromSec && word.toSec <= toSec).length;

function quietNear(facts: FactsFile, atSec: number): number {
    const near = factsOf(facts, "loudness").filter(
        (fact) => fact.atSec >= atSec - QUIET_SEC.before && fact.atSec <= atSec + QUIET_SEC.after
    );
    return near.sort((a, b) => a.z - b.z)[0]?.atSec ?? atSec;
}

/** The part of a clip that is worth watching; the sides that stay as they are when something happens in them. */
function partOf(scene: Scene, lead: number, tail: number): Kept | null {
    const { facts, context } = scene;
    const { best, setup } = shapeOf(scene);
    const [whole, ...more] = context.kept;

    // Somebody has cut it already.
    if (!best || best.score < STRONG.normal || !whole || more.length > 0) {
        return null;
    }

    // What is cut away already happens to nobody.
    const isKept = (part: Part) => part.fromSec < whole.toSec && part.toSec > whole.fromSec;
    const all = reactions(facts).filter(isKept);
    let end = best.toSec;

    for (const part of all.filter((item) => item.toSec > best.peakSec)) {
        if (part.fromSec - end <= GAP_SEC) {
            end = Math.max(end, part.toSec);
        }
    }

    const later = all.filter((part) => part.fromSec > end);
    end = Math.max(end, ...later.filter((part) => part.fromSec - end <= AGAIN_SEC).map((part) => part.toSec));
    const meetings = signalSource("meeting")
        .spans(facts)
        .filter((span) => span.score >= SECOND_OVER && isKept(span));
    const isMoreToCome = [...later, ...meetings].some((part) => part.fromSec > end);

    for (const word of factsOf(facts, "word")) {
        if (word.toSec > end && word.fromSec - end <= SAYS_ON_SEC) {
            end = word.toSec;
        }
    }

    // Where it began: the sign that came first can be a head that moved long before it.
    const happened = itHappened
        .find(scene, () => 0)
        .moments.find((moment) => moment.peakSec >= best.fromSec && moment.peakSec <= best.toSec);
    const began = happened?.fromSec ?? best.fromSec;
    const first = Math.min(began, setup?.fromSec ?? began);
    const fromSec = quietNear(facts, first - lead);
    const { withinSec, showSec } = GOOD_PART.endWord;
    const word = gameEnds(facts).find(
        (item) => item.fromSec > best.peakSec && item.fromSec - best.peakSec <= withinSec
    );
    // The game says how it ended, and nobody says it better. The menu between his reaction and that word goes.
    const wordEnd = word && Math.min(word.toSec, word.fromSec + showSec);
    const toSec = Math.min(whole.toSec, wordEnd !== undefined && wordEnd > end ? wordEnd : end + tail);
    const wait =
        word && wordEnd !== undefined && wordEnd > end ? { fromSec: end + 1, toSec: word.fromSec - 0.4 } : null;
    const cutsStart = fromSec - whole.fromSec >= GOOD_PART.leastCutSec && wordsBetween(facts, 0, fromSec) < STORY_WORDS;
    const cutsEnd =
        whole.toSec - toSec >= GOOD_PART.leastCutSec &&
        !isMoreToCome &&
        wordsBetween(facts, toSec, whole.toSec) < STORY_WORDS;
    const part = { fromSec: cutsStart ? fromSec : whole.fromSec, toSec: cutsEnd ? toSec : whole.toSec };
    const least = inMode(GOOD_PART.holeSec, context.look.mode);
    const isCut = wait !== null && cutsEnd && wait.toSec - wait.fromSec >= 1;
    const holes = [
        ...holesIn(facts, part, least)
            .flatMap((hole) => outside(hole, best))
            .filter((hole) => hole.toSec - hole.fromSec >= least - 2 * HOLE_ROOM_SEC)
            .filter((hole) => !isCut || hole.toSec < wait.fromSec || hole.fromSec > wait.toSec),
        ...(isCut ? [wait] : []),
    ].sort((a, b) => a.fromSec - b.fromSec);
    const gone = holes.reduce((sum, hole) => sum + hole.toSec - hole.fromSec, 0);
    const isLeft = part.toSec - part.fromSec - gone >= GOOD_PART.leastLeftSec;
    return (cutsStart || cutsEnd || holes.length > 0) && isLeft ? { ...part, holes } : null;
}

const quietSides = defineFact<Kept>({
    id: "good-part",
    phrase: "the best moment stands far from the start or from the end, and nothing happens in between",
    none: "the clip is about its best moment already, or a story leads to it",
    find(scene) {
        const { told, look } = scene.context;
        const { mode } = look;

        // A reader knows which parts tell the story, and this rule sees only where it is quiet.
        if ((told?.parts.length ?? 0) > 1) {
            return [];
        }

        const part = partOf(scene, inMode(GOOD_PART.lead, mode), inMode(GOOD_PART.tail, mode));
        const { best } = shapeOf(scene);
        return part && best
            ? [
                  {
                      fromSec: best.fromSec,
                      toSec: best.toSec,
                      peakSec: best.peakSec,
                      score: best.score,
                      sure: 0.8,
                      say: `the best moment is at ${best.peakSec.toFixed(0)} s, and before and after it nothing happens`,
                      data: part,
                  },
              ]
            : [];
    },
});

/** A viewer decides in the first seconds. A quiet ride before the crash is what he does not wait for. */
export class GoodPart extends ClipEffect<typeof PARAMS> {
    readonly id = "good-part";
    readonly title = "Only the good part";
    readonly about =
        "Cuts the quiet seconds at the start and at the end, so that the clip begins shortly before it happens.";
    readonly group = "picture";
    readonly worth = 1;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["perfect-loop"] };
    readonly params = PARAMS;
    readonly when = quietSides;

    build(_moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { mode } = scene.context.look;
        const lead = own.lead ?? inMode(GOOD_PART.lead, mode);
        const tail = own.tail ?? inMode(GOOD_PART.tail, mode);
        const part = partOf(scene, lead, tail);
        const [whole] = scene.context.kept;

        if (!part || !whole) {
            return refuse("too little of the clip would be left, or something happens in the part that would go");
        }

        const ops: EditOp[] = [
            ...(part.fromSec > whole.fromSec
                ? [{ op: "cut", from: sec(whole.fromSec), to: sec(part.fromSec) } as const]
                : []),
            ...part.holes.map((hole) => ({ op: "cut", from: sec(hole.fromSec), to: sec(hole.toSec) }) as const),
            ...(part.toSec < whole.toSec ? [{ op: "cut", from: sec(part.toSec), to: sec(whole.toSec) } as const] : []),
        ];
        const gone = part.holes.reduce((sum, hole) => sum + hole.toSec - hole.fromSec, 0);
        const taken = whole.toSec - whole.fromSec - (part.toSec - part.fromSec - gone);
        return {
            ops,
            does: `Keep ${clockAt(part.fromSec)} to ${clockAt(part.toSec)}${part.holes.map((hole) => `, without ${clockAt(hole.fromSec)} to ${clockAt(hole.toSec)}`).join("")}`,
            // What the clip has then depends on every other cut, so only what this one takes is always true.
            note: `It takes ${taken.toFixed(1)} s out.`,
            fromSec: part.fromSec,
            toSec: part.toSec,
            values: { lead, tail },
        };
    }
}

export const goodPart = new GoodPart();
