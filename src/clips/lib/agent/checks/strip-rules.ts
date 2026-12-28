import { LAYER_NAMES } from "../../scenes/layouts";
import { clipSecondAt } from "../clock";
import { type View, viewsAt } from "../views";
import { type Evidence, type Grey, LOOK } from "./evidence";
import type { Finding } from "./finding";
import { stripRepair } from "./layout-repair";
import { type Cells, cellsOf, middleOf, openPart, type Part, partsOf } from "./parts";

/** An average over some seconds: what moves goes grey, and what stands there all the time stays sharp. */
interface Window extends Part {
    mean: Float32Array;
    /** How much each point changes. */
    spread: Float32Array;
}

const WINDOW_SEC = 1.5;

function windowsOf(frames: readonly Grey[]): Window[] {
    const size = Math.round(WINDOW_SEC * LOOK.fps);
    return Array.from({ length: Math.floor(frames.length / size) }, (_, index) => {
        const part = frames.slice(index * size, (index + 1) * size);
        const mean = new Float32Array(LOOK.width * LOOK.height);
        const spread = new Float32Array(mean.length);

        for (const { light } of part) {
            for (let at = 0; at < mean.length; at++) {
                mean[at] += light[at] / size;
            }
        }

        for (const { light } of part) {
            for (let at = 0; at < mean.length; at++) {
                spread[at] += Math.abs(light[at] - mean[at]) / size;
            }
        }

        return { fromSec: part[0].atSec, toSec: part[0].atSec + WINDOW_SEC, mean, spread };
    });
}

/** A strip this wide is a slice of a menu or of another window; up to `thin` it is the border of a window. */
const STRIP = { thin: 0.03, widest: 0.36 };
const STRIP_STEP = 7;
/** Shares of the rows: a panel that stands still, a blurred bar, and the calm inside of such a bar. */
const STRIP_ROWS = { panel: 0.86, bar: 0.62, smooth: 0.12 };
const STRIP_NEXT = 4;
const STRIP_STILL = 5;
const STRIP_LEAST_SEC = { thin: 3, wide: 4 };

/** The width of a strip at one side of a part that a straight line cuts off from the rest, or 0. */
export function stripAt(window: Pick<Window, "mean" | "spread">, cells: Cells, side: "left" | "right"): number {
    const { left, top, right, bottom } = cells;
    const width = right - left;
    const rows = bottom - top;
    const column = (step: number) => (side === "left" ? left + step : right - 1 - step);
    const most = Math.floor(width * STRIP.widest);
    /** In how many rows the brightness jumps here, and in how many the outer side stands still, 0..1. */
    const steps = Array.from({ length: most + STRIP_NEXT + 1 }, (_, step) => {
        let jumps = 0;
        let still = 0;

        for (let row = top; row < bottom; row++) {
            const at = row * LOOK.width;
            const outer = window.mean[at + column(Math.max(0, step - 1))];
            const inner = window.mean[at + column(Math.min(width - 1, step + 1))];
            jumps += Math.abs(outer - inner) > STRIP_STEP ? 1 : 0;
            still += window.spread[at + column(Math.max(0, step - 1))] < STRIP_STILL ? 1 : 0;
        }

        return { jumps: jumps / rows, still: still / rows };
    });
    let best = { step: 0, jumps: 0 };

    for (let step = 1; step <= most; step++) {
        const { jumps, still } = steps[step];
        const isPanel = jumps > STRIP_ROWS.panel && still > STRIP_ROWS.panel;
        // A blurred bar moves with what is blurred in it, but it has no edge of its own before the line.
        const isBar =
            step > STRIP_NEXT * 2 &&
            jumps > STRIP_ROWS.bar &&
            steps[step + STRIP_NEXT].jumps < jumps / 2 &&
            steps.slice(1, step - STRIP_NEXT).every((other) => other.jumps < STRIP_ROWS.smooth);

        if ((isPanel || isBar) && jumps > best.jumps) {
            best = { step, jumps };
        }
    }

    return best.step / width;
}

const LEAST_HEIGHT = 0.12;
const NAMES: Readonly<Record<string, string>> = {
    Face: "face",
    Game: "game",
    [LAYER_NAMES["camera-person"]]: "one person",
    [LAYER_NAMES["camera-person-2"]]: "other person",
};

/** A slice of a menu, of a window or of its border at the side of the picture. */
export function strips(evidence: Evidence): Finding[] {
    const { frames, project } = evidence;
    const hits = windowsOf(frames).flatMap((window) => {
        const views = viewsAt(project, clipSecondAt(project, middleOf(window)));
        const open = partsOf(views).map((view) => ({ view, box: openPart(view, views) }));
        return open
            .filter(({ box }) => box.height > LEAST_HEIGHT)
            .flatMap(({ view, box }) =>
                (["left", "right"] as const).flatMap((side) => {
                    const share = stripAt(window, cellsOf(box), side);
                    return share > 0 ? [{ playsSec: middleOf(window), side, share, box, view }] : [];
                })
            );
    });
    const kind = (hit: { side: string; view: View; share: number }) =>
        `${hit.side} ${hit.view.name} ${hit.share <= STRIP.thin ? "thin" : "wide"}`;
    return [...Map.groupBy(hits, kind).values()].flatMap((group): Finding[] => {
        const seconds = group.length * WINDOW_SEC;
        const [widest] = [...group].sort((a, b) => b.share - a.share);
        const { side, share, box, view, playsSec } = widest;
        const thin = share <= STRIP.thin;

        if (seconds < (thin ? STRIP_LEAST_SEC.thin : STRIP_LEAST_SEC.wide)) {
            return [];
        }

        const at = group.map((hit) => clipSecondAt(project, hit.playsSec));
        const lastSec = project.source.durationUs / 1e6;
        const from = Math.max(0, Math.min(...at) - WINDOW_SEC);
        const to = Math.min(lastSec, Math.max(...at) + WINDOW_SEC);
        const repair = stripRepair(evidence, { view, side, share, from, to });
        const what = thin ? "A thin line of another window" : "An edge of a menu or another window";
        const away = side === "left" ? "right" : "left";
        return [
            {
                rule: "strip",
                playsSec,
                sees: `${what} shows at the ${side} side of the ${NAMES[view.name] ?? "picture"} for ${Math.round(seconds)} s`,
                weight: thin ? "taste" : "fix",
                marks: [
                    { x: side === "left" ? 0 : 1 - share, y: box.y, width: Math.max(share, 0.01), height: box.height },
                ],
                ...(repair
                    ? { repair }
                    : { advice: `Move the crop of this part ${Math.max(1, Math.round(share * 100))}% to the ${away}` }),
            },
        ];
    });
}
