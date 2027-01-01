import type { Size } from "../crop";
import type { WideWishes } from "../effects/wide-layout";
import type { Fact, FactOf, FactsFile } from "../facts";
import type { ClipLook } from "../look";
import type { Beat, Span } from "./beats";
import type { Liked } from "./for-format";
import type { SceneSpan } from "./spans";

/** A layout that plays for less than this is a flicker. */
export const LEAST_SEC = 4;

/** He is there for so much of the time, or his large picture shows a chair. */
export const THERE = 0.55;

export interface WidePlanInput {
    facts: FactsFile;
    source: Size;
    canvas: Size;
    scenes: readonly SceneSpan[];
    /** What plays of the clip. */
    kept: readonly Span[];
    look?: Pick<ClipLook, "layout">;
    /** What a person chose for the clip's own shape, in the layouts of this one. */
    likes?: readonly Liked[];
    /** The controls of the layout for the whole clip. */
    wishes?: WideWishes;
    may: (atSec: number) => boolean;
}

export const spanOf = (beats: readonly Beat[]): Span => ({
    fromSec: beats[0].fromSec,
    toSec: beats[beats.length - 1].toSec,
});

export const isAway = ({ seen }: Beat) => seen < THERE;

/** When a text stands in what plays. One reading stands for the second after it. Null: hardly ever. */
function textInPlay(text: FactOf<"screen-text">, kept: readonly Span[]): FactOf<"screen-text"> | null {
    const parts = kept.flatMap(({ fromSec, toSec }) => {
        const from = Math.max(fromSec, text.atSec);
        const to = Math.min(toSec, (text.toSec ?? text.atSec) + 1);
        return to - from >= 0.5 ? [{ from, to }] : [];
    });
    const last = parts.at(-1);
    return last ? { ...text, atSec: parts[0].from, toSec: Math.max(parts[0].from, last.to - 1) } : null;
}

/** What was seen while the clip does not play says nothing about the clip, and neither does a text that stood there. */
export const playedIn = (facts: FactsFile, kept: readonly Span[]): FactsFile => ({
    ...facts,
    facts: facts.facts.flatMap((fact): Fact[] => {
        if (fact.kind === "head" || fact.kind === "motion") {
            return kept.some(({ fromSec, toSec }) => fact.atSec >= fromSec && fact.atSec <= toSec) ? [fact] : [];
        }

        return fact.kind === "screen-text" ? [textInPlay(fact, kept) ?? []].flat() : [fact];
    }),
});
