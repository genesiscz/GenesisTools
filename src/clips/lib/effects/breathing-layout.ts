import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { BREATHING, type BreathingValues } from "../breathing";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { UPRIGHT_ONLY } from "../clip-format";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { Stack } from "../layout";
import { defineParams, type ReadValues, type ValuesOf } from "../params";
import type { ClipContext } from "../proposals";
import { stackBetween } from "../stack";
import { bannerLayers } from "../wide-banner";
import { UNDERLAP } from "./face-over-game";
import { portraitFrame } from "./portrait";

type LayerKey = NonNullable<Extract<EditOp, { op: "layerAdd" }>["track"]>[number];

const PARAMS = defineParams([
    {
        id: "talks",
        label: "Height of the face while he talks",
        kind: "number",
        min: 0.35,
        max: 0.7,
        step: 0.01,
        unit: "percent",
        default: BREATHING.face,
        main: true,
    },
    {
        id: "quiet",
        label: "Height of the face while he is quiet",
        kind: "number",
        min: 0.18,
        max: 0.45,
        step: 0.01,
        unit: "percent",
        default: BREATHING.game,
        main: true,
    },
    {
        id: "move",
        label: "Time for one change",
        kind: "number",
        min: 0.2,
        max: 2,
        step: 0.05,
        unit: "seconds",
        default: BREATHING.moveSec,
        main: true,
    },
    {
        id: "least",
        label: "Shortest time between two changes",
        kind: "number",
        min: 2,
        max: 15,
        step: 0.5,
        unit: "seconds",
        default: BREATHING.leastSec,
    },
    { id: "laugh", label: "It grows for a laugh too", kind: "switch", default: BREATHING.growsOn !== "talk" },
]);

/** The layout is planned before any effect runs, so the plan reads these controls too. */
export function breathingWishes(read: ReadValues): BreathingValues {
    const { talks, quiet, move, least, laugh } = read(breathingLayout.id, PARAMS);
    return { face: talks, game: quiet, moveSec: move, leastSec: least, growsOn: laugh ? "talk-and-laugh" : "talk" };
}

/** The way of the seam in this many straight steps, which together look like one soft move. */
const STEPS = 14;

const percent = (share: number) => `${Math.round(share * 100)}%`;
const us = (seconds: number) => Math.round(seconds * 1e6);

/** The two pictures of one moment as keys. Each step is a real layout, so the seam never opens on its way. */
function keysAt(stack: Stack, atSec: number): { face: LayerKey; game: LayerKey } {
    const { seam, webcam, game } = stack;
    return {
        face: { atUs: us(atSec), x: 0.5, y: seam / 2, width: 1, crop: webcam },
        game: { atUs: us(atSec), x: 0.5, y: (1 + seam) / 2 - UNDERLAP, width: 1, crop: game },
    };
}

/** Scenes that touch are one: the seam moves between them. A scene with a hole before it starts at its own place. */
function scenesOf(stacks: readonly Stack[]): Stack[][] {
    const scenes: Stack[][] = [];

    for (const stack of stacks) {
        const last = scenes.at(-1)?.at(-1);

        if (last && Math.abs(last.toSec - stack.fromSec) < 0.01) {
            scenes.at(-1)?.push(stack);
        } else {
            scenes.push([stack]);
        }
    }

    return scenes;
}

function layersOf(scene: readonly Stack[], { source, canvas }: ClipContext, moveSec: number): EditOp[] {
    const keys = scene.flatMap((stack, index) => {
        const next = scene[index + 1];
        const own = [keysAt(stack, index === 0 ? stack.fromSec : stack.fromSec + moveSec / 2)];

        if (!next) {
            return own;
        }

        // Half of the way lies before the sentence starts.
        const start = next.fromSec - moveSec / 2;
        const moves = Array.from({ length: STEPS }, (_, step) => {
            const t = step / STEPS;
            const share = t * t * (3 - 2 * t);
            return keysAt(stackBetween({ from: stack, to: next, share, source, canvas }), start + t * moveSec);
        });
        return [...own, ...moves];
    });
    const times = { startUs: us(scene[0].fromSec), endUs: us(scene.at(-1)?.toSec ?? scene[0].toSec) };
    const part = { op: "layerAdd", kind: "video", source: "movie", ...times, x: 0.5, width: 1 } as const;
    return [
        { ...part, name: "Game", y: keys[0].game.y, crop: keys[0].game.crop, track: keys.map((key) => key.game) },
        { ...part, name: "Face", y: keys[0].face.y, crop: keys[0].face.crop, track: keys.map((key) => key.face) },
    ];
}

const total = (spans: readonly Stack[]) => spans.reduce((sum, span) => sum + span.toSec - span.fromSec, 0);
const stacksOf = ({ context }: Scene) => context.layout.flatMap((span) => (span.kind === "stack" ? [span] : []));

const moving = defineFact<Stack[]>({
    id: "talk-and-quiet",
    phrase: "a webcam window stands in the picture, and he talks in one part and is quiet in another",
    none: (scene) =>
        stacksOf(scene).length > 0
            ? "he talks or is quiet the whole time, so nothing has to change"
            : "no webcam window was found that shows long enough",
    find(scene) {
        const stacks = stacksOf(scene);
        const talks = stacks.filter((span) => span.large === "face");
        const quiet = stacks.filter((span) => span.large === "game");

        if (talks.length === 0 || quiet.length === 0) {
            return [];
        }

        const when = talks.map((span) => `${clockAt(span.fromSec)} to ${clockAt(span.toSec)}`).join(", ");
        return [
            {
                fromSec: stacks[0].fromSec,
                toSec: Math.max(...stacks.map((span) => span.toSec)),
                peakSec: stacks[0].fromSec,
                score: 1,
                sure: 1,
                say: `he talks or a long line of the game has to be whole in some parts (${when}), and for ${total(quiet).toFixed(0)} s his lips are still and the game moves`,
                data: stacks,
            },
        ];
    },
});

export class BreathingLayout extends ClipEffect<typeof PARAMS> {
    readonly id = "breathing-layout";
    readonly title = "Layout that breathes";
    readonly about = "Face above and game below, and the face grows while he talks and the game while he is quiet.";
    readonly group = "picture";
    readonly worth = 0.96;
    readonly formats = UPRIGHT_ONLY;
    readonly needs = ["webcam"] as const;
    readonly offAtFirst = true;
    readonly whyOff =
        "A picture that changes its size again and again is a matter of taste. Drafts get the steady layout.";
    readonly params = PARAMS;
    readonly when = moving;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const stacks = moving.of(moment);

        if (!stacks) {
            return refuse("he talks or is quiet the whole time, so nothing has to change");
        }

        const layers = scenesOf(stacks).flatMap((scene) => layersOf(scene, context, own.move));
        const banners = stacks.flatMap((span) =>
            bannerLayers({ facts, span, source: context.source, canvas: context.canvas })
        );
        return {
            ops: [portraitFrame(), ...layers, ...banners],
            does: `Face above and game below, with a seam that moves: the face takes ${percent(own.talks)} of the height or ${percent(own.quiet)}`,
        };
    }
}

export const breathingLayout = new BreathingLayout();
