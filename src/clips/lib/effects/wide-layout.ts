import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { type Built, ClipEffect } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { LayoutSpan } from "../layout";
import { listed } from "../moments";
import { defineParams, type ReadValues } from "../params";
import { type LayoutId, layoutRow } from "../scenes/layouts";
import { partLayers } from "../scenes/part-layers";

const PARAMS = defineParams([
    {
        id: "faces",
        label: "His face gets large where he laughs or tells something",
        kind: "switch",
        default: true,
        main: true,
    },
    {
        id: "corner",
        label: "Size of the face in the corner",
        kind: "number",
        min: 0.16,
        max: 0.5,
        step: 0.01,
        unit: "percent",
        default: 0.29,
        main: true,
    },
]);

/** What a person wants of all stretches together. The layout is planned before any effect runs, so the plan reads it. */
export interface WideWishes {
    faces: boolean;
    corner: number;
}

export const wideWishes = (read: ReadValues): WideWishes => read(wideLayout.id, PARAMS);

type Laid = Extract<LayoutSpan, { kind: "parts" }>;

/** The stretches in which something else shows than the stream. */
export const wideParts = defineFact<Laid[]>({
    id: "wide-parts",
    phrase: "the picture is as wide as the stream",
    none: ({ context }) =>
        context.layout.flatMap((span) => (span.kind === "source" && span.why ? [span.why] : []))[0] ??
        "the stream shows all there is already",
    find({ context }) {
        const spans = context.layout.flatMap((span) => (span.kind === "parts" ? [span] : []));
        return spans.length === 0
            ? []
            : [
                  {
                      fromSec: spans[0].fromSec,
                      toSec: Math.max(...spans.map((span) => span.toSec)),
                      peakSec: spans[0].fromSec,
                      score: 1,
                      sure: 1,
                      say: spans.every(({ parts }) => parts.every(({ part }) => part === "picture"))
                          ? "lists and bars of the stream stand over the picture"
                          : "in the stream his face is small, and its frames stand over the game",
                      data: spans,
                  },
              ];
    },
});

/** The layers of the laid stretches, and the sentence that says what was done. */
export function laidParts(spans: readonly Laid[], context: Scene["context"], picture: string): Built {
    const named = [...Map.groupBy(spans, ({ layout }) => layout)].map(([layout, own]: [LayoutId, Laid[]]) => {
        const times = own.map(({ fromSec, toSec }) => `${clockAt(fromSec)} to ${clockAt(toSec)}`);
        return `"${layoutRow(layout).title}" (${listed(times)})`;
    });
    return {
        ops: spans.flatMap((span): EditOp[] => partLayers(span, context)),
        does: `Lay the ${picture} picture out as ${listed(named)}`,
        note: "It changes only where a scene or a sentence ends.",
    };
}

export class WideLayout extends ClipEffect<typeof PARAMS> {
    readonly id = "wide-layout";
    readonly title = "Layout of a wide picture";
    readonly about =
        "In a wide picture: the game without the frames of the stream, his face large beside it, or only his face.";
    readonly group = "picture";
    readonly worth = 0.95;
    readonly needs = ["webcam"] as const;
    readonly params = PARAMS;
    readonly formats = ["16x9"] as const;
    readonly when = wideParts;

    build(moment: Moment, _values: unknown, { context }: Scene): Built {
        return laidParts(wideParts.of(moment) ?? [], context, "wide");
    }
}

export const wideLayout = new WideLayout();
