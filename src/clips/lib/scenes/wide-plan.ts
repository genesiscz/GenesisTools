import { sharedArea } from "../crop";
import type { LayoutSpan } from "../layout";
import { type ArrangeInput, arrange, layOut, partsOf } from "./arrange";
import { type Beat, beatsOf, type Span, secondsOf } from "./beats";
import { blockedBy, type LayoutId, layoutRow } from "./layouts";
import { areWorthHalves } from "./side-by-side";
import type { SceneSpan } from "./spans";
import { faultsOf, sameWindows } from "./wide-faults";
import { LEAST_SEC, playedIn, spanOf, type WidePlanInput } from "./wide-input";
import { LOOK, type Look, looksIn } from "./wide-looks";
import { longRowsOf } from "./wide-rows";

/**
 * How a clip fills a wide picture. The stream is wide already, so the plan answers one question for each sentence: what
 * is worth looking at now? The game while something happens in it, him while the game shows a menu, and both large where
 * he laughs about it. It is calm: a layout stays for four seconds at least and changes only at a border of the beats.
 */

/** Beats that follow each other and are laid out alike. */
interface Stretch {
    beats: Beat[];
    layout: LayoutId;
    /** A person chose it for this stretch. */
    chosen?: true;
}

/** A stretch of the game, with the looks at his face that fit into it. */
function gameStretches(beats: Beat[], input: WidePlanInput, beside: { before: boolean; after: boolean }): Stretch[] {
    const { facts } = input;
    const { cutOut } = beats[0].scene;
    const layout: LayoutId = !beats[0].scene.boxes.camera || cutOut ? "as-streamed" : "game-corner";
    const most = Math.max(1, Math.floor(secondsOf(beats) / LOOK.everySec));
    const taken: Look[] = [];
    /** Between two changes, and to a large face beside this stretch, four seconds of the game have to play. */
    const fits = (look: Look) => {
        const all = [...taken, look].sort((a, b) => a.from - b.from);
        return [...all, null].every((next, index) => {
            const start = index === 0 ? 0 : all[index - 1].to + 1;
            const end = next ? next.from : beats.length;
            const gap = secondsOf(beats.slice(start, Math.max(start, end)));
            const isEdge = index === 0 ? !beside.before : next === null && !beside.after;
            return end >= start && (gap >= LEAST_SEC || (gap === 0 && isEdge));
        });
    };

    for (const look of input.wishes?.faces === false ? [] : looksIn(beats, facts).slice(0, LOOK.tries)) {
        if (taken.length >= most) {
            break;
        }

        if (fits(look) && isClean(look.layout, beats.slice(look.from, look.to + 1), input)) {
            taken.push(look);
        }
    }

    const stretches: Stretch[] = [];
    let at = 0;

    for (const look of taken.sort((a, b) => a.from - b.from)) {
        if (look.from > at) {
            stretches.push({ beats: beats.slice(at, look.from), layout });
        }

        stretches.push({ beats: beats.slice(look.from, look.to + 1), layout: look.layout });
        at = look.to + 1;
    }

    return at < beats.length ? [...stretches, { beats: beats.slice(at), layout }] : stretches;
}

/** What the picture falls back to when a layout has a fault, the best first. */
const PLAINER: Readonly<Partial<Record<LayoutId, readonly LayoutId[]>>> = {
    "face-fills": ["face-beside", "game-corner", "as-streamed"],
    "two-halves": ["face-fills", "game-corner", "as-streamed"],
    "face-beside": ["game-corner", "as-streamed"],
    "game-corner": ["as-streamed"],
};

/** The game stands still between two looks at the face, so its picture is planned once for a window. */
const ONCE: ReadonlySet<LayoutId> = new Set(["game-corner", "as-streamed"]);

function inputFor(
    scene: SceneSpan,
    id: LayoutId,
    span: Span,
    { facts, source, canvas, wishes }: WidePlanInput
): ArrangeInput {
    return {
        row: layoutRow(id),
        boxes: scene.boxes,
        byHand: new Set(scene.byHand),
        values: scene.layout === id ? scene.values : id === "game-corner" && wishes ? { width: wishes.corner } : {},
        facts,
        span: { fromSec: span.fromSec, toSec: span.toSec },
        source,
        canvas,
        cutOut: scene.cutOut,
        people: scene.people,
    };
}

/** Whether a layout shows these beats without a fault. */
function isClean(id: LayoutId, beats: readonly Beat[], input: WidePlanInput): boolean {
    const [{ scene }] = beats;
    return (
        !blockedBy(layoutRow(id), scene.boxes) &&
        faultsOf(arrange(inputFor(scene, id, spanOf(beats), input)), scene, input.facts).length === 0
    );
}

export function planWide(given: WidePlanInput): LayoutSpan[] {
    const { scenes, kept } = given;
    const input = { ...given, facts: playedIn(given.facts, kept) };
    const { facts } = input;
    const beats = beatsOf({ facts, scenes, kept });

    if (beats.length === 0) {
        return [{ kind: "source", fromSec: 0, toSec: facts.durationSec, layout: "as-streamed" }];
    }

    // What a person chose stands. What is between two such scenes is planned by itself.
    const groups: Array<{ chosen: LayoutId | null; beats: Beat[] }> = [];

    for (const beat of beats) {
        const chosen = beat.scene.layout;
        const last = groups.at(-1);

        if (last && last.chosen === chosen && (!chosen || last.beats[0].scene === beat.scene)) {
            last.beats.push(beat);
        } else {
            groups.push({ chosen, beats: [beat] });
        }
    }

    const stretches = groups.flatMap(({ chosen, beats: own }): Stretch[] => {
        if (chosen) {
            return [{ beats: own, layout: chosen, chosen: true }];
        }

        const rows = longRowsOf(own, input);
        return rows.flatMap((row, index): Stretch[] => {
            const isFace = (other: number) => rows[other]?.asks === "face";
            return row.asks === "stream"
                ? [{ beats: row.beats, layout: "as-streamed" }]
                : row.asks === "face"
                  ? [{ beats: row.beats, layout: "face-fills" }]
                  : gameStretches(row.beats, input, { before: isFace(index - 1), after: isFace(index + 1) });
        });
    });
    const laid = stretches.flatMap((stretch, index) => {
        const next = stretches[index + 1]?.beats[0].fromSec ?? facts.durationSec;
        return partsFor(stretch, stretches, input).map((span, at, all) => ({
            ...span,
            // Between two pieces of the clip nothing plays, and no hole may stand in the plan.
            fromSec: index === 0 && at === 0 ? 0 : span.fromSec,
            toSec: at === all.length - 1 ? next : all[at + 1].fromSec,
        }));
    });
    return joined(laid);
}

/** One stretch laid out: once for each place of the window in it. */
function partsFor(stretch: Stretch, all: readonly Stretch[], input: WidePlanInput): LayoutSpan[] {
    const scenes: Array<{ scene: SceneSpan; beats: Beat[] }> = [];

    for (const beat of stretch.beats) {
        const last = scenes.at(-1);

        if (last && sameWindows(last.scene, beat.scene)) {
            last.beats.push(beat);
        } else {
            scenes.push({ scene: beat.scene, beats: [beat] });
        }
    }

    return scenes.flatMap(({ scene, beats }) => {
        const span = spanOf(beats);
        const planned = (id: LayoutId): LayoutSpan[] => {
            const same = all
                .filter(({ layout }) => layout === id)
                .flatMap((other) => other.beats.filter((beat) => sameWindows(beat.scene, scene)));
            const whole = ONCE.has(id) && same.length > 0 ? spanOf(same) : span;
            return stretch.chosen
                ? layOut(inputFor(scene, id, span, input))
                : [{ ...arrange(inputFor(scene, id, whole, input)), ...span }];
        };
        const isPossible = (id: LayoutId) => !blockedBy(layoutRow(id), scene.boxes);

        if (stretch.chosen) {
            return isPossible(stretch.layout) ? planned(stretch.layout) : planned("as-streamed");
        }

        const isPair = stretch.layout === "face-fills" && scene.people && areWorthHalves(scene.people);
        const first: LayoutId = isPair ? "two-halves" : stretch.layout;
        const tries = [first, ...(PLAINER[first] ?? [])].filter(isPossible);
        const best = tries.map(planned).find(([only]) => faultsOf(only, scene, input.facts).length === 0);
        return best ?? planned("as-streamed");
    });
}

/** Two stretches that touch and show the same are one. */
function joined(spans: readonly LayoutSpan[]): LayoutSpan[] {
    const list: LayoutSpan[] = [];

    for (const span of spans) {
        const last = list.at(-1);

        if (last && isSame(last, span)) {
            last.toSec = span.toSec;
        } else {
            list.push({ ...span });
        }
    }

    return list;
}

function isSame(a: LayoutSpan, b: LayoutSpan): boolean {
    const [first, second] = [partsOf(a), partsOf(b)];
    return (
        a.layout === b.layout &&
        first.length === second.length &&
        first.every(
            ({ part, source, canvas }, index) =>
                part === second[index].part &&
                sharedArea(source, second[index].source) > 0.99 &&
                sharedArea(canvas, second[index].canvas) > 0.99
        )
    );
}
