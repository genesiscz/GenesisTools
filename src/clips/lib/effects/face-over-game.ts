import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect } from "../clip-effect";
import { UPRIGHT_ONLY } from "../clip-format";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import { bandsOf, type LayoutSpan, type StackWishes } from "../layout";
import type { ClipLook } from "../look";
import { listed } from "../moments";
import { defineParams, type ReadValues, type ValuesOf } from "../params";
import { layoutRow, SHOWS_PEOPLE } from "../scenes/layouts";
import { partLayers } from "../scenes/part-layers";
import { bannerLayers } from "../wide-banner";
import { sec } from "./make";
import { movingHalves } from "./moving-halves";
import { portraitFrame } from "./portrait";

/** The lower picture reaches this far under the upper one, so that rounding never leaves a line between them. */
export const UNDERLAP = 0.002;

const PARAMS = defineParams([
    {
        id: "face-height",
        label: "Height of the face",
        kind: "number",
        min: 0.2,
        max: 0.7,
        step: 0.01,
        unit: "percent",
        default: null,
        main: true,
        part: "seam",
    },
    { id: "swap", label: "Game above, face below", kind: "switch", default: false, main: true },
    { id: "follow-face", label: "The face stays in the middle of its half", kind: "switch", default: true },
    {
        id: "face-part",
        label: "What shows of his camera",
        kind: "box",
        of: "source",
        default: null,
        main: true,
        part: "face",
    },
    { id: "game-part", label: "What shows of the game", kind: "box", of: "source", default: null, part: "game" },
]);

type LaidOut = Extract<LayoutSpan, { kind: "stack" | "parts" }>;

/** Stretches that touch and show the face alone, as one. */
function stretchesOf(spans: readonly LaidOut[]): Array<{ fromSec: number; toSec: number }> {
    const isFace = (span: LaidOut) => span.kind === "stack" && span.seam >= 1;
    return spans.reduce<Array<{ fromSec: number; toSec: number; isFace: boolean }>>((list, span) => {
        const last = list.at(-1);

        if (last?.isFace && isFace(span) && span.fromSec - last.toSec < 0.05) {
            last.toSec = span.toSec;
        } else {
            list.push({ fromSec: span.fromSec, toSec: span.toSec, isFace: isFace(span) });
        }

        return list;
    }, []);
}

/** The scenes that a layout of the list puts together from parts, when it stands still. */
const stacks = defineFact<LaidOut[]>({
    id: "steady-stacks",
    phrase: "a small webcam window stands in the picture",
    none: ({ context }) =>
        context.layout.some((span) => span.kind === "stack" || span.kind === "parts")
            ? "the layout of this clip moves"
            : "no webcam window was found that shows long enough",
    find({ context }) {
        // What shows only people belongs to the effect that shows the face alone, apart from the pauses of a game.
        const spans = context.layout.flatMap((span) =>
            span.kind === "stack" || (span.kind === "parts" && (!SHOWS_PEOPLE.has(span.layout) || span.paused))
                ? [span]
                : []
        );

        // A layout that breathes is the proposal of its own effect, which draws every scene of the clip.
        if (spans.length === 0 || spans.some((span) => span.kind === "stack" && span.large)) {
            return [];
        }

        const shown = spans.flatMap((span) => (span.kind === "stack" ? [span.webcam.width] : []));
        const width = Math.round(Math.max(0, ...shown) * 100);
        return [
            {
                fromSec: spans[0].fromSec,
                toSec: Math.max(...spans.map((span) => span.toSec)),
                peakSec: spans[0].fromSec,
                score: 1,
                sure: 1,
                say: width > 0 ? `the webcam is small (${width}% of the width)` : "a tall crop would cut the picture",
                data: spans,
            },
        ];
    },
});

/** The layout is planned before any effect runs, so the plan reads these controls too. */
export function stackWishes(read: ReadValues, look: ClipLook): StackWishes {
    const values = read(faceOverGame.id, PARAMS);
    return {
        faceHeight: values["face-height"],
        swap: values.swap,
        facePart: values["face-part"],
        gamePart: values["game-part"],
        alone: look.layout === "face",
    };
}

export class FaceOverGame extends ClipEffect<typeof PARAMS> {
    readonly id = "face-over-game";
    readonly title = "Face over game";
    readonly about = "The webcam fills the top of the 9:16 picture and the game stands below it.";
    readonly group = "picture";
    readonly worth = 0.95;
    readonly formats = UPRIGHT_ONLY;
    readonly needs = ["webcam"] as const;
    readonly params = PARAMS;
    readonly when = stacks;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built {
        const spans = stacks.of(moment) ?? [];
        const drawn = spans.flatMap((span): EditOp[] => {
            if (span.kind === "parts") {
                return partLayers(span);
            }

            const times = { startUs: Math.round(span.fromSec * 1e6), endUs: Math.round(span.toSec * 1e6) };
            const part = { op: "layerAdd", kind: "video", source: "movie", ...times, x: 0.5, width: 1 } as const;
            const { face, game } = bandsOf(span);
            const faceLayer = { ...part, name: "Face", crop: span.webcam, y: sec(face.top + face.height / 2) };

            if (span.seam >= 1) {
                return [faceLayer];
            }

            const under = span.swapped ? UNDERLAP : -UNDERLAP;
            const banners = bannerLayers({ facts, span, source: context.source, canvas: context.canvas });
            return [
                { ...part, name: "Game", crop: span.game, y: sec(game.top + game.height / 2 + under) },
                ...banners,
                faceLayer,
            ];
        });
        const layers = movingHalves(drawn, { facts, follow: own["follow-face"] });
        // Shots of the same face follow each other without a gap: that is one stretch for a person who reads it.
        const timesOf = (list: readonly LaidOut[]) =>
            listed(stretchesOf(list).map(({ fromSec, toSec }) => `${clockAt(fromSec)} to ${clockAt(toSec)}`));
        const pauses = spans.filter((span) => span.kind === "parts" && span.paused);
        const when = timesOf(spans.filter((span) => !pauses.includes(span)));
        const paused =
            pauses.length > 0 ? ` While the game is on pause (${timesOf(pauses)}), only the face shows.` : "";
        const [first] = spans.flatMap((span) => (span.kind === "stack" ? [span] : []));
        const named = [
            ...new Set(spans.flatMap((span) => (span.kind === "parts" ? [layoutRow(span.layout).title] : []))),
        ];

        if (!first) {
            return {
                ops: [portraitFrame(), ...layers],
                does:
                    pauses.length === spans.length
                        ? `Show only the face while the game is on pause (${timesOf(pauses)})`
                        : `Lay the picture out as "${named.join('", then "')}" (${when})`,
            };
        }

        const alone = first.seam >= 1;
        const order = first.swapped ? "the game above and the face below" : "the face above and the game below";
        const often = spans.length === 2 ? "once" : `${spans.length - 1} times`;
        const where = alone ? "to the one who speaks, or after a head that moved" : "where the scene does";
        const changes = spans.length > 1 ? ` It changes ${often}, ${where}.` : "";
        // Every scene with a webcam is one answer of the person: nobody wants the layout for half of the game.
        return {
            ops: [portraitFrame(), ...layers],
            does: alone ? `Fill the picture with the face (${when})` : `Put ${order} (${when})`,
            note: `${alone ? "The face looks soft when it is this large." : "A tall crop would show only one of the two."}${changes}${paused}`,
            values: {
                "face-height": first.seam,
                "face-part": first.webcam,
                "game-part": alone ? null : first.game,
            },
        };
    }
}

export const faceOverGame = new FaceOverGame();
