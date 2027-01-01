import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { all, type Moment, rule, type Scene, signal } from "../conditions";
import { factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import type { Span } from "../place-text";
import { sec } from "./make";
import { TEXT_LOOK, WORDS, writeSeries } from "./text-parts";

/** Longer than this it is no awkward moment, but an empty part of the clip. */
const MAX_SEC = 15;
const LOUD_Z = 2;
const LABELS: Record<string, string> = { cs: "TICHO", sk: "TICHO" };

const PARAMS = defineParams([
    { ...WORDS, label: "What it says before the seconds" },
    ...TEXT_LOOK,
    {
        id: "most",
        label: "It counts up to",
        kind: "number",
        min: 2,
        max: 15,
        step: 1,
        unit: "seconds",
        default: 8,
    },
]);

/** Whether something is heard in the silence: a laugh or a bang fills it, and then nothing is awkward. */
function isLoud({ facts }: Scene, fromSec: number, toSec: number): boolean {
    return (
        factsOf(facts, "loudness").some((fact) => fact.z >= LOUD_Z && fact.atSec > fromSec && fact.atSec < toSec) ||
        factsOf(facts, "sound").some(
            (fact) => fact.label !== "silence" && fact.score >= 0.5 && fact.fromSec < toSec && fact.toSec > fromSec
        )
    );
}

export class SilenceMeter extends ClipEffect<typeof PARAMS> {
    readonly id = "silence-meter";
    readonly title = "Silence meter";
    readonly about = "After a sentence that nobody answers, a counter shows the seconds without a word.";
    readonly group = "words";
    readonly worth = 0.55;
    readonly onlyOffered = true;
    readonly needs = ["words"] as const;
    readonly params = PARAMS;
    readonly when = all(
        signal("pause").over(0.5).lasting(3),
        rule(`the silence is no longer than ${MAX_SEC} s`, ({ fromSec, toSec }) =>
            toSec - fromSec <= MAX_SEC
                ? null
                : `${Math.round(toSec - fromSec)} s without a word are an empty part and no joke`
        ),
        rule("nothing is heard in it", ({ fromSec, toSec }, scene) =>
            isLoud(scene, fromSec + 0.3, toSec) ? "something is heard in that silence" : null
        )
    );

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const start = moment.peakSec;
        // Put there by hand, the silence is as long as the next word lets it be.
        const next = factsOf(facts, "word")
            .filter((word) => word.fromSec > start + 0.05)
            .map((word) => word.fromSec);
        const end = moment.toSec > start + 1 ? moment.toSec : Math.min(facts.durationSec, ...next);
        const seconds = Math.min(own.most, Math.floor(end - start));

        if (seconds < 1) {
            return refuse("somebody speaks again within a second");
        }

        const words = own.text ?? LABELS[context.language ?? ""] ?? "SILENCE";
        const texts = Array.from({ length: seconds }, (_, index): { text: string; during: Span } => ({
            text: `${words} ${index + 1} s`,
            during: { fromSec: start + index + 1, toSec: Math.min(end, start + index + 2) },
        })).filter(({ during }) => during.toSec - during.fromSec >= 0.3);
        const written = writeSeries({
            scene,
            own,
            texts,
            sizes: [0.07, 0.055],
            wanted: { x: 0.5, y: 0.6 },
            animate: { kind: "fade", ms: 100 },
            insists: own.text !== null,
        });

        if ("refused" in written) {
            return written;
        }

        return {
            ops: written.ops,
            does: `Count the silence from ${clockAt(start)}`,
            note: factsOf(facts, "word").some((word) => word.estimated)
                ? "The word times are estimated, so check them with the voice."
                : undefined,
            fromSec: sec(texts[0]?.during.fromSec ?? start),
            toSec: texts.at(-1)?.during.toSec,
            values: { ...written.values, text: words },
        };
    }
}

export const silenceMeter = new SilenceMeter();
