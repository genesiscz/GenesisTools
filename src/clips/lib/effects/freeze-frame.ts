import { type Built, BY_HAND, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import {
    all,
    any,
    called,
    heShows,
    inside,
    itIsHim,
    type Moment,
    reaction,
    rule,
    type Scene,
    signal,
} from "../conditions";
import { signalSource } from "../conditions/signal-adapters";
import { factsOf } from "../facts";
import { headNear, layoutAt, middleOf, onCanvas } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import type { ZoomOp } from "../place-text";
import { nameMatcher } from "../viewer-names";
import { captionsTaken } from "./acting-captions";
import { bandAt, bandZoom, everybodyIn, holding, pointIn } from "./band-zoom";
import { frozenFrame, sec } from "./make";
import { opensWide } from "./punch-in";
import { type TEXT_LOOK, TEXT_LOOK_LATER, WORDS, writeText } from "./text-parts";

const WORD_WITHIN_SEC = 3;
const MIN_LETTERS = 4;
/** Captions without full stops do not say where a sentence ends, so a longer silence has to. */
const QUIET_AFTER_SEC = 1.2;
/** A word whose end reaches this little past the stop is over: the ends of words are not that exact. */
const WORD_TAIL_SEC = 0.15;

/** The sound stops with the picture. At the start of a laugh or after it that is a joke, in the middle it is a fault. */
const LONG_SOUNDS = ["laugh", "scream", "shout"] as const;
const BREAKS_SEC = 0.8;

/** How long a stopped picture stands. */
export const [HOLD] = defineParams([
    {
        id: "hold",
        label: "How long the picture stands still",
        kind: "number",
        min: 0.3,
        max: 2.5,
        step: 0.1,
        unit: "seconds",
        default: 0.8,
        main: true,
    },
]);

const PARAMS = defineParams([
    HOLD,
    { ...WORDS, label: "The word in the picture" },
    {
        id: "strength",
        label: "How close the face comes",
        kind: "number",
        min: 1,
        max: 2,
        step: 0.05,
        unit: "times",
        default: 1.2,
        main: true,
    },
    ...TEXT_LOOK_LATER.map((param) => (param.id === "look" ? { ...param, default: "outline" } : param)),
]);
type Own = ValuesOf<typeof TEXT_LOOK> & { hold: number; text: string | null; strength: number };

const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "");

/** The word that the reaction hangs on: the longest of the last three that were said. */
function wordBefore({ facts, context }: Scene, atSec: number): string | undefined {
    const names = nameMatcher(context.viewers);
    return factsOf(facts, "word")
        .filter((word) => word.toSec <= atSec + 0.1 && word.toSec > atSec - WORD_WITHIN_SEC)
        .sort((a, b) => b.toSec - a.toSec)
        .slice(0, 3)
        .map((word) => lettersOf(word.text))
        .filter((word) => word.length >= MIN_LETTERS && !names.isName(word))
        .sort((a, b) => b.length - a.length)[0];
}

/** A picture that may stop: his face shows, and he does not go on talking over it. */
export const mayStop = [
    inside(0.6),
    rule("his face is in the picture", ({ peakSec }, { facts }) =>
        headNear(facts, peakSec) ? null : "his face is not in the picture then"
    ),
    rule("it breaks no laugh", ({ peakSec }, { facts }) =>
        LONG_SOUNDS.flatMap((id) => signalSource(id).spans(facts)).some(
            (span) => span.fromSec < peakSec - 0.2 && span.toSec > peakSec + BREAKS_SEC
        )
            ? "he is in the middle of it, and a stopped picture would break it"
            : null
    ),
    rule("nobody goes on talking", ({ peakSec }, { facts }) =>
        // The picture stops a tenth after the moment: no word may be on then, and none may follow at once.
        factsOf(facts, "word").some(
            (word) =>
                (word.fromSec <= peakSec + 0.12 && word.toSec > peakSec + 0.1 + WORD_TAIL_SEC) ||
                (word.fromSec > peakSec + 0.12 && word.fromSec < peakSec + QUIET_AFTER_SEC)
        )
            ? "he goes on talking, and a stopped picture would cut the sentence"
            : null
    ),
] as const;

/**
 * The face says it: the mouth stays open while the voice jumps. Without that only a very strong reaction is worth a
 * stopped picture. A soft zoom is the calmer answer to the others.
 */
export const faceOfShock = called(
    "his mouth stays open or his face and his hands show it while he laughs or shouts, or the reaction is very strong ({laugh-over} or stronger)",
    any(
        all(
            any(signal("mouth").over(0.4), heShows(0.5)),
            any(
                signal("shout").helping(),
                signal("scream").helping(),
                signal("laugh").helping(),
                signal("loud").helping()
            )
        ),
        reaction(0.3)
    )
);

export class FreezeFrame extends ClipEffect<typeof PARAMS> {
    readonly id = "freeze-frame";
    readonly onlyOffered = true;
    readonly title = "Freeze on the reaction";
    readonly about = "The picture stops for a moment on the face, close, with the word that caused it.";
    readonly group = "picture";
    readonly size = "large";
    readonly worth = 0.8;
    readonly needs = ["face"] as const;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["cut-out", "depth-move"] };
    readonly params = PARAMS;
    readonly when = all(faceOfShock, itIsHim, ...mayStop);

    build(moment: Moment, values: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const own = values as Own;
        const { facts, context } = scene;
        const { from, to, op: freeze } = frozenFrame(moment.peakSec + 0.1, own.hold);
        const head = headNear(facts, from);

        if (!head || to + 0.3 > facts.durationSec) {
            return refuse(head ? "the clip ends there" : "his face is not in the picture then");
        }

        const span = layoutAt(context.layout, from);
        const face = middleOf(onCanvas({ ...context, box: head.box, span }));
        const band = bandAt(span, face);
        const point = band && pointIn(band, face);
        const zoom: ZoomOp = {
            op: "zoom",
            from: sec(from - 0.25),
            to: sec(from + 0.4),
            scale: own.strength,
            focus: { x: sec(face.x), y: sec(face.y) },
            easeInMs: 150,
            easeOutMs: 250,
            target: "canvas",
        };
        // Whoever shares the camera with him stays whole.
        const all = span && band && point ? everybodyIn(facts, span, band) : null;
        const scale = all && band ? Math.min(own.strength, band.source.width / all.width) : own.strength;
        const isClose = scale > 1.001;
        const zooms = isClose && !point ? [zoom] : [];
        const inBand =
            isClose && band && point
                ? [
                      bandZoom({
                          band,
                          face: all ? holding(point, all, band.source.width / scale) : point,
                          scale,
                          from: sec(from - 0.25),
                          to: sec(from + 0.4),
                          easeInSec: 0.15,
                          easeOutSec: 0.25,
                      }),
                  ]
                : [];
        // The captions show the word already, and twice the same word looks like a mistake.
        const isRead = captionsTaken(facts, context).some(
            (text) => text.fromSec < from + 0.4 && text.toSec > from - 0.2
        );
        const said = isRead ? undefined : wordBefore(scene, from);
        const word = (own.text ?? said)?.toLocaleUpperCase(context.language ?? "cs");

        // A face alone can carry it when it shows the shock. Else the word is what the picture stops for.
        if (!word && !isRead && !opensWide(facts, moment.peakSec) && moment.say !== BY_HAND) {
            return refuse("no word was said that the picture could stop on");
        }

        // It is there before the picture stops, so that it does not fade in over the frozen frame.
        const during = { fromSec: sec(from - 0.2), toSec: sec(from + 0.4) };
        const written =
            word &&
            writeText({
                scene,
                own,
                text: word,
                during,
                sizes: [0.13, 0.1, 0.08],
                wanted: { x: 0.5, y: 0.6 },
                zooms,
                animate: { kind: "fade", ms: 100 },
                insists: own.text !== null,
            });
        const text = written && !("refused" in written) ? written : null;
        return {
            ops: [freeze, ...zooms, ...inBand, ...(text ? [text.op] : [])],
            does: `Stop the picture for ${own.hold} s at ${clockAt(from)}${text ? ` and show the word "${word}"` : ""}`,
            fromSec: from,
            toSec: from + 0.4,
            quality: text ? 1 : 0.85,
            values: { ...text?.values, text: word ?? null },
        };
    }
}

export const freezeFrame = new FreezeFrame();
