import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { planCamera } from "../camera-path";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { UPRIGHT_ONLY } from "../clip-format";
import { defineFact, type Moment, type Scene } from "../conditions";
import { factsOf } from "../facts";
import { FOLLOWS, type HeadWishes, headViewOf, type LayoutSpan } from "../layout";
import { defineParams, type ReadValues, type ValuesOf } from "../params";
import type { ClipContext } from "../proposals";
import { type LayoutId, SHOWS_PEOPLE } from "../scenes/layouts";
import { partLayers } from "../scenes/part-layers";
import { type Split, splitStretches, twoPeople } from "../two-people";
import { portraitFrame } from "./portrait";

/** Fewer sampled frames than this with a head are a chance hit and no person to follow. */
const MIN_HEADS = 5;
/** A shorter piece of two speakers above each other is a flash and nothing to see. */
const LEAST_SPLIT_SEC = 0.5;

const PARAMS = defineParams([
    {
        id: "closer",
        label: "How close the picture is",
        kind: "number",
        min: 1,
        max: 2,
        step: 0.02,
        unit: "times",
        default: 1,
        main: true,
    },
    {
        id: "aside",
        label: "Head to the left or to the right",
        kind: "number",
        min: -0.3,
        max: 0.3,
        step: 0.01,
        unit: "percent",
        default: 0,
    },
    {
        id: "room",
        label: "Room beside the head",
        kind: "number",
        min: 0.31,
        max: 1,
        step: 0.01,
        unit: "percent",
        default: null,
        main: true,
    },
    {
        id: "follow",
        label: "The camera goes with the head",
        kind: "choice",
        options: [
            { id: "always", title: "Face always in the middle" },
            { id: "calm", title: "Calm, moves only when it must" },
            { id: "still", title: "Stands still" },
        ],
        default: "always",
        main: true,
        // Before 2026-12-31 it was a switch.
        was: { true: "always", false: "still" },
    },
    // Off, the camera goes to the one who speaks. In a narrow picture that a person chose, they stand above each other.
    { id: "both", label: "Everybody in the camera stays in the picture", kind: "switch", default: true },
]);

/** The layout is planned before any effect runs, so the plan reads these controls too. */
export function headWishes(read: ReadValues): HeadWishes {
    const values = read(headCenter.id, PARAMS);
    return {
        closer: values.closer,
        aside: values.aside,
        follow: FOLLOWS.find((follow) => follow === values.follow) ?? "always",
        room: values.room,
        everybody: values.both,
    };
}

/** The scenes in which the camera follows the head. */
const headSpans = (layout: readonly LayoutSpan[]) => layout.filter((span) => span.kind === "head");
/** The scenes that show people as parts of the picture: a head with room beside it, or two people. Nothing moves. */
const roomSpans = (layout: readonly LayoutSpan[]) =>
    layout.flatMap((span) => (span.kind === "parts" && SHOWS_PEOPLE.has(span.layout) && !span.paused ? [span] : []));
type PeopleSpan = ReturnType<typeof roomSpans>[number];

/** What a person reads about the parts, by the layout that takes the most time. */
function wordsFor(spans: readonly PeopleSpan[]): { say: string; does: string; note: string } {
    const secondsOf = (id: LayoutId) =>
        spans.reduce((sum, { layout, fromSec, toSec }) => sum + (layout === id ? toSec - fromSec : 0), 0);
    const [most] = [...SHOWS_PEOPLE].sort((a, b) => secondsOf(b) - secondsOf(a));

    if (most === "two-people") {
        return {
            say: "two people sit side by side, and one wide picture shows both of them small",
            does: "Show the two people one above the other",
            note: "Nothing moves.",
        };
    }

    if (most === "speaker") {
        const cuts = spans.filter(({ layout }) => layout === most).length - 1;
        return {
            say: "two people speak in turns",
            does: "Show the one who speaks",
            note:
                cuts > 0
                    ? `It cuts ${cuts} ${cuts === 1 ? "time" : "times"}, at the ends of sentences.`
                    : "Only one of them speaks clearly, so it never cuts.",
        };
    }

    return {
        say: "the head with everything on it is wider than the picture",
        does: "Show the head with room beside it",
        note: "Nothing moves.",
    };
}
const startOf = (spans: readonly LayoutSpan[]) => Math.min(...spans.map((span) => span.fromSec));
const endOf = (spans: readonly LayoutSpan[]) => Math.max(...spans.map((span) => span.toSec));
/** The share of the source's width that a 9:16 picture of its whole height shows. */
const shownOf = ({ source, canvas }: ClipContext) => (canvas.width / canvas.height) * (source.height / source.width);

const persons = defineFact<{ lostSec: number }>({
    id: "person-to-follow",
    phrase: "a person is in the picture, and nobody stands in a small webcam window",
    none: ({ facts, context }) =>
        factsOf(facts, "head").length < MIN_HEADS
            ? "no person was seen long enough to follow"
            : shownOf(context) >= 1
              ? "the picture is as tall as the clip already"
              : "every scene of the clip has another layout",
    find({ facts, context }) {
        const roomy = roomSpans(context.layout);
        const spans = [...headSpans(context.layout), ...roomy];
        const shown = shownOf(context);
        const path = shown < 1 && planCamera({ facts, shown, spans: context.layout });

        if (spans.length === 0 || !path || factsOf(facts, "head").length < MIN_HEADS) {
            return [];
        }

        const times = { fromSec: startOf(spans), toSec: endOf(spans), peakSec: startOf(spans) };

        if (roomy.length > 0) {
            const { say } = wordsFor(roomy);
            return [{ ...times, score: 1, sure: 0.95, say, data: { lostSec: path.lostSec } }];
        }

        const lost = path.lostSec >= 0.5;
        return [
            {
                ...times,
                score: lost ? 1 : 0.75,
                sure: 0.95,
                say: lost
                    ? `a crop that stands still loses the head for ${path.lostSec.toFixed(1)} s`
                    : "the face is what people watch",
                data: { lostSec: path.lostSec },
            },
        ];
    },
});

/** Where both people speak and do not fit beside each other, one is shown above the other. */
function splitLayers(splits: readonly Split[]): EditOp[] {
    return splits.flatMap((split): EditOp[] => {
        const times = { startUs: Math.round(split.fromSec * 1e6), endUs: Math.round(split.toSec * 1e6) };
        const part = { op: "layerAdd", kind: "video", source: "movie", ...times, x: 0.5, width: 1 } as const;
        return [
            { ...part, name: "Left person", crop: split.top, y: 0.25 },
            { ...part, name: "Right person", crop: split.bottom, y: 0.75 },
        ];
    });
}

export class HeadCenter extends ClipEffect<typeof PARAMS> {
    readonly id = "head-center";
    readonly title = "Head in the centre";
    readonly about =
        "The person fills the picture: the camera keeps the face in the middle, or the head has room and nothing moves.";
    readonly group = "picture";
    readonly worth = 0.92;
    readonly formats = UPRIGHT_ONLY;
    readonly params = PARAMS;
    readonly when = persons;

    build(_moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const spans = headSpans(context.layout);
        const roomy = roomSpans(context.layout);
        const all = [...spans, ...roomy];
        const shown = shownOf(context);
        const path = shown < 1 ? planCamera({ facts, shown, spans: context.layout }) : undefined;

        if (all.length === 0 || !path) {
            return refuse("no person is there that the camera could follow");
        }

        const layers = roomy.flatMap((span) => partLayers(span));
        const [wide] = roomy.flatMap((span) => span.parts.filter(({ part, role }) => part === "camera" && !role));
        const values = { room: wide ? wide.source.width : null };

        if (spans.length === 0) {
            const { say: _say, ...told } = wordsFor(roomy);
            return {
                ops: [portraitFrame(), ...layers],
                ...told,
                fromSec: startOf(all),
                toSec: endOf(all),
                values,
            };
        }

        const reactions = factsOf(facts, "sound").filter(
            (fact) => (fact.label === "laugh" || fact.label === "shout") && fact.score >= 0.5
        );
        const both = own.both ? splitStretches(twoPeople(facts, shown), { ...context, reactions }) : [];
        // A stretch can run over several layouts, and it is shown in each part that has a head.
        const splits = both.flatMap((split) =>
            spans.flatMap((span) => {
                const fromSec = Math.max(split.fromSec, span.fromSec);
                const toSec = Math.min(split.toSec, span.toSec);
                return toSec - fromSec >= LEAST_SPLIT_SEC ? [{ ...split, fromSec, toSec }] : [];
            })
        );
        const closer = headViewOf(context.layout)?.closer ?? 1;
        const follow = headViewOf(context.layout)?.follow ?? "always";
        const calm = path.moves > 0 ? `moves ${path.moves} ${path.moves === 1 ? "time" : "times"}` : "stands still";
        const how =
            follow === "always"
                ? "follows the point between the eyes and the nose, so the face stays in the middle"
                : calm;
        const edge =
            path.edgeSec >= 1
                ? ` The face stands at the edge of the stream for ${path.edgeSec.toFixed(1)} s, so the camera stops there.${
                      path.closerAtEdge
                          ? ` With "How close the picture is" at ${path.closerAtEdge} it would be in the middle.`
                          : ""
                  }`
                : "";
        const two = splits.length > 0 ? " Where both speak and do not fit, one is shown above the other." : "";
        const middle =
            own.aside === 0 ? "the head in the middle" : `the head on the ${own.aside > 0 ? "right" : "left"}`;
        return {
            ops: [
                portraitFrame({ ...(closer === 1 ? {} : { scale: closer }), focusTrack: path.keys }),
                ...splitLayers(splits),
                ...layers,
            ],
            does: `Fill the 9:16 picture with ${middle}`,
            note: `The camera ${how}.${edge}${two}${roomy.length > 0 ? " Where the head is wider than the picture, it has room and nothing moves." : ""}`,
            fromSec: startOf(all),
            toSec: endOf(all),
            ...(wide ? { values } : {}),
        };
    }
}

export const headCenter = new HeadCenter();
