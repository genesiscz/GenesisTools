import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import {
    all,
    any,
    either,
    itHappened,
    itIsHim,
    layout,
    type Moment,
    reaction,
    rule,
    type Scene,
    signal,
} from "../conditions";
import { type SignalId, type SignalSpan, signalSource } from "../conditions/signal-adapters";
import { WHOLE } from "../crop";
import type { FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { hasHalf, layoutAt, meantAt } from "../layout";
import { ZOOM } from "../modes";
import { median, motionOver, movesBetween } from "../motion";
import { defineParams, type SpanValue, type ValuesOf } from "../params";
import { cameraBand } from "./band-zoom";
import { closeUps, gameWaits, regionFor } from "./close-face";
import { frozenFrame, sec } from "./make";
import { zoomOn } from "./punch-in";

/** What people react to happens before the reaction. */
const BEFORE_SEC = 1.7;
const AFTER_SEC = 0.3;
/** A replay of a sentence is only slow speech, so at most this many words may fall into the range. */
const MAX_WORDS = 2;
const GAP_SEC = 0.35;
/** A menu, a desktop or a film on pause has 0 to 1 of 255. */
const LEAST_MOVES = 2;
const WAIT_SEC = 5;
const LONGEST_WAIT_SEC = 4;
const LENGTH_SEC = BEFORE_SEC + AFTER_SEC;
const LOOK_SEC = { before: 2.5, after: 1.2 };
/** The change is this many times as large as the usual one around it. */
const STANDS_OUT = 1.6;

const PARAMS = defineParams([
    {
        id: "speed",
        label: "Speed of the replay",
        kind: "number",
        min: 0.25,
        max: 1,
        step: 0.05,
        unit: "times",
        default: 0.5,
        main: true,
    },
    { id: "when", label: "What plays again", kind: "span", minSec: 0.4, maxSec: 8, default: null, main: true },
    {
        id: "times",
        label: "How often it plays again",
        kind: "number",
        min: 1,
        max: 3,
        step: 1,
        unit: "count",
        default: 1,
    },
    { id: "sign", label: "Show the speed in the picture", kind: "switch", default: true },
    { id: "face", label: "Then his face close", kind: "switch", default: true, main: true },
    {
        id: "stop",
        label: "Stop the picture right before it",
        kind: "number",
        min: 0,
        max: 1.5,
        step: 0.1,
        unit: "seconds",
        default: null,
        help: "Without a choice only the wild mode does it.",
    },
]);

/** So long the picture holds its breath before it happens. */
const WILD_STOP_SEC = 0.6;

const wordsIn = (facts: FactsFile) => factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);

/** The first pause after the reaction, so the replay never cuts a sentence in two. */
function pauseAfter(words: readonly FactOf<"word">[], afterSec: number, durationSec: number): number | undefined {
    let at = afterSec;

    for (const word of words.filter((item) => item.toSec > afterSec)) {
        if (word.fromSec - at >= GAP_SEC) {
            break;
        }

        at = Math.max(at, word.toSec);
    }

    return at - afterSec <= WAIT_SEC ? Math.min(at + 0.1, durationSec) : undefined;
}

/** The game stops a little after it: the fall, the hit, the red picture. The replay holds all of it and the stop. */
const AFTER_STOP_SEC = 0.3;
const HAPPENS_SEC = 2.7;
/** Long enough to see what he does, and no longer: then the clip goes on. */
const FACE_SEC = { most: 4, least: 1.2 };
/** A laugh this strong is his, and nothing may stand in it. */
const LAUGHS_OVER = 0.5;

const laughsAt = (facts: FactsFile, atSec: number) =>
    signalSource("laugh")
        .spans(facts)
        .some((span) => span.score >= LAUGHS_OVER && span.fromSec < atSec - 0.3 && span.toSec > atSec + 1);

/** The two seconds around the largest change of the picture close to the reaction: that is what he reacts to. */
function rangeOf(moment: Moment, { facts }: Scene): SpanValue {
    const { peakSec } = moment;
    const happening = itHappened.of(moment);

    if (happening) {
        const end = Math.min(facts.durationSec, Math.max(HAPPENS_SEC, happening.atSec + AFTER_STOP_SEC));
        return { fromSec: sec(end - HAPPENS_SEC), toSec: sec(end) };
    }

    const near = motionOver(facts, WHOLE).filter(
        ({ atSec }) => atSec >= peakSec - LOOK_SEC.before && atSec <= peakSec + LOOK_SEC.after
    );
    const top = near.sort((a, b) => b.amount - a.amount)[0];
    const usual = median(near.map(({ amount }) => amount));
    // Where the picture moves evenly nothing stands out, and then it was right before the reaction.
    const toSec = top && top.amount >= usual * STANDS_OUT ? top.atSec + LENGTH_SEC / 2 : peakSec + AFTER_SEC;
    const end = Math.min(facts.durationSec, Math.max(toSec, LENGTH_SEC));
    return { fromSec: sec(end - LENGTH_SEC), toSec: sec(end) };
}

/** How long the sound of the reaction itself goes on: the laugh, and not everything that is heard around it. */
function lastsUntil(moment: Moment): number {
    const own = moment.parts.filter((part) => part.fromSec <= moment.peakSec + 0.1 && part.toSec >= moment.peakSec);
    return own.length > 0
        ? Math.max(...own.filter((part) => part.parts.length === 0).map((part) => part.toSec))
        : moment.toSec;
}

const AFTER_IT = ["hand-face", "arms-up", "laugh", "smile"] as const satisfies readonly SignalId[];

/** Both hands on the head are wider than the face, so the whole height of his camera shows, over half of the picture. */
function halfFace(fromSec: number, toSec: number, scene: Scene): EditOp | null {
    const { facts, context } = scene;
    const span = layoutAt(context.layout, fromSec);
    const meant = meantAt(facts, (fromSec + toSec) / 2, 3);
    const band = cameraBand(span, meant?.head.box);

    // Of two people who share the camera only the one who clearly reacts gets it for himself.
    if (!band || !meant || !(meant.isClear || hasHalf(span)) || !gameWaits(scene, fromSec, toSec)) {
        return null;
    }

    const { head } = meant;
    const region = regionFor(span, true, head.box);
    const within = band.source;
    const share = head.box.height / within.height;
    const track = closeUps({ from: fromSec, to: toSec, face: head.box, within, share, region }, scene);
    return region.height < 1 && track.length > 0
        ? {
              op: "layerAdd",
              kind: "video",
              source: "movie",
              name: "Only the face",
              crop: track[0].crop,
              ...(track.length > 1 ? { track } : {}),
              startUs: Math.round(fromSec * 1e6),
              endUs: Math.round(toSec * 1e6),
              x: 0.5,
              y: region.y + region.height / 2,
              width: 1,
          }
        : null;
}

/** What the replay is for: what he does when he has seen it. */
function faceAfter(backSec: number, shows: SignalSpan | undefined, scene: Scene) {
    const seen =
        shows ??
        AFTER_IT.flatMap((id) => signalSource(id).spans(scene.facts)).find(
            (span) => span.score >= 0.4 && span.toSec > backSec + FACE_SEC.least && span.fromSec < backSec + 3
        );

    if (!seen) {
        return null;
    }

    const fromSec = Math.max(backSec + 0.05, seen.fromSec - 0.3);
    const half = halfFace(fromSec, Math.min(seen.toSec + 0.3, fromSec + FACE_SEC.most), scene);

    if (half) {
        return half;
    }

    const zoom = zoomOn(
        {
            fromSec,
            toSec: Math.min(seen.toSec + 0.3, fromSec + FACE_SEC.most),
            atSec: Math.max(fromSec, seen.peakSec),
            scale: ZOOM.most[scene.context.look.mode],
            easeOutSec: 0.5,
            leastSec: FACE_SEC.least,
        },
        { strength: null, speed: 0.35, target: null, when: null },
        scene
    );
    return "refused" in zoom ? null : zoom.op;
}

export class InstantReplay extends ClipEffect<typeof PARAMS> {
    readonly id = "instant-replay";
    readonly title = "Instant replay";
    readonly about = "The moment before a strong reaction plays again at half speed. At most one in a clip.";
    readonly group = "picture";
    readonly size = "star";
    readonly worth = 1;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["reaction-first", "rewind"] };
    readonly params = PARAMS;
    readonly when = all(
        either(
            itHappened,
            all(
                reaction(0.1),
                itIsHim,
                // The face alone, twice and slow, shows nothing new. Something has to have happened in the picture.
                any(
                    layout("stack", "parts"),
                    signal("motion").over(0.3),
                    signal("picture-change").over(0.4).helping(),
                    signal("fall-back").over(0.5).helping()
                )
            )
        ),
        rule("something came before it", ({ peakSec }) =>
            peakSec >= BEFORE_SEC + 0.5 ? null : "the clip starts with it, so nothing came before"
        ),
        rule("something moves in it", (moment, scene) => {
            const { fromSec, toSec } = rangeOf(moment, scene);
            const moves = movesBetween(scene.facts, fromSec, toSec);
            return moves === null || moves >= LEAST_MOVES
                ? null
                : "the picture stands still there, on a menu or a page";
        }),
        rule(`no more than ${MAX_WORDS} words are said while it happens`, (moment, scene) => {
            const { fromSec, toSec } = rangeOf(moment, scene);
            const said = wordsIn(scene.facts).filter((word) => word.toSec > fromSec && word.fromSec < toSec).length;
            return said <= MAX_WORDS ? null : `${said} words are said there, and slow speech is no replay`;
        })
    );

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts } = scene;
        const range = own.when ?? rangeOf(moment, scene);
        const happening = itHappened.of(moment);
        // What happened plays again at once: he has not reacted yet, and his face comes after it.
        const over = happening ? happening.atSec - 0.2 : lastsUntil(moment);

        if (happening && laughsAt(facts, happening.atSec) && !own.when) {
            return refuse("he laughs there already, and a replay would break it");
        }

        if (over - moment.peakSec > LONGEST_WAIT_SEC && !own.when) {
            // Streamers are angry at clips that cut their laugh, and a laugh of this length is the best part.
            return refuse(`it goes on for ${(over - moment.peakSec).toFixed(0)} s, and a replay would break it`);
        }

        const after = Math.max(range.toSec, Math.min(over, moment.peakSec + LONGEST_WAIT_SEC) + 0.3);
        const back = pauseAfter(wordsIn(facts), after, facts.durationSec);

        if (back === undefined || back < range.toSec) {
            return refuse("he goes on talking after it, and a replay would cut the sentence");
        }

        const { fromSec, toSec } = range;
        const again = {
            op: "speed",
            from: sec(fromSec),
            to: sec(toSec),
            factor: own.speed,
            replayAt: sec(back),
        } as const;
        const stop = own.stop ?? (scene.context.look.mode === "wild" && happening ? WILD_STOP_SEC : 0);
        const before = stop > 0 ? [frozenFrame(Math.max(0, fromSec - 0.05), stop).op] : [];
        const face = own.face ? faceAfter(back, happening?.shows, scene) : null;
        const often = own.times === 1 ? "once more" : `${own.times} times more`;
        return {
            ops: [
                ...before,
                ...Array.from({ length: own.times }, () => again),
                ...(own.sign ? [{ op: "autoSpeed", badge: true } as const] : []),
                ...(face ? [face] : []),
            ],
            does: `Show ${clockAt(fromSec)} to ${clockAt(toSec)} ${often} at ${own.speed} times the speed${face ? ", then his face close" : ""}`,
            fromSec: back,
            toSec: back + (own.times * (toSec - fromSec)) / own.speed,
            values: { when: range, stop },
        };
    }
}

export const instantReplay = new InstantReplay();
