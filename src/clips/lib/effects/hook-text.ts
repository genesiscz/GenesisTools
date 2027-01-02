import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { glueNumbers } from "../caption-numbers";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { type LayoutSpan, layoutAt } from "../layout";
import type { ValuesOf } from "../params";
import type { Place } from "../place-text";
import type { Variant } from "../proposals";
import { readTitles, type TitlesFile } from "../titles";
import { readable, spanOf, TEXT, writeText } from "./text-parts";

const SHOW_SEC = 2;
const MIN_SEC = 1;

interface Hook {
    id: string;
    text: string;
    why: string;
}

const writtenHook = ({ text, lines, unheardNames }: TitlesFile["hooks"][number], index: number): Hook => ({
    id: `hook-${index + 1}`,
    text,
    why: `It comes from line ${lines.join(", ")} of the transcript.${
        unheardNames.length > 0 ? ` Check the name ${unheardNames.join(", ")}: no line of the clip holds it.` : ""
    }`,
});
/** It is the one text that has to stop a thumb, so it wraps later than the others. */
const WIDE = 0.74;

/**
 * Over the picture, where the eye goes first. With the camera above and the game below the captions stand on the line
 * between them and his head stands on top, so the hook goes into the lower part of the game.
 */
const placeOf = (span: LayoutSpan | undefined): Place =>
    span?.kind === "stack" && !span.swapped && span.seam < 1 ? { x: 0.5, y: 0.7 } : { x: 0.5, y: 0.16 };

const hooks = defineFact<Hook[]>({
    id: "written-hooks",
    phrase: "a hook was written for this clip",
    none: "no hook was written for this clip yet",
    find({ facts, context }) {
        const told = context.told?.hook;
        const written = [
            ...(readTitles(facts.movie)?.hooks ?? []).map(writtenHook),
            ...(told ? [{ id: "told", text: told, why: "The reader wrote it for this moment." }] : []),
        ];
        const fromSec = Math.min(...context.kept.map((part) => part.fromSec));
        const first = context.kept.find((part) => part.fromSec === fromSec);

        if (written.length === 0 || !first || first.toSec - fromSec < MIN_SEC) {
            return [];
        }

        const say = "the first seconds decide who stays";
        const toSec = Math.min(fromSec + SHOW_SEC, first.toSec);
        return [{ fromSec, toSec, peakSec: fromSec, score: 1, sure: 1, say, data: written }];
    },
});

/** The hook that `tools clips titles` saved, as text over the first seconds. It reads the saved answer only. */
export class HookText extends ClipEffect<typeof TEXT> {
    readonly id = "hook-text";
    readonly title = "Hook text";
    readonly about =
        `Writes one of the saved hooks over the first seconds. Make the hooks first: ${toolCommand("clips titles")}.`;
    readonly group = "words";
    readonly worth = 0.8;
    readonly stands = "start";
    readonly params = TEXT;
    readonly when = hooks;

    build(moment: Moment, own: ValuesOf<typeof TEXT>, scene: Scene): Built | Refused {
        const versions = [
            // What a person writes is one more version, so that the others are still there to go back to.
            ...(own.text ? [{ id: "own", text: own.text, why: "Your own words." }] : []),
            ...(hooks.of(moment) ?? []),
        ];
        const variants = versions.flatMap(
            ({ id, text, why }): Array<Variant & { during: { fromSec: number; toSec: number } }> => {
                const during = spanOf(own.when, readable(moment, text, scene, SHOW_SEC));
                const written = writeText({
                    scene,
                    own,
                    text: glueNumbers(text),
                    during,
                    sizes: [0.095, 0.085, 0.075, 0.06],
                    wrap: WIDE,
                    outside: 0.17,
                    wanted: placeOf(layoutAt(scene.context.layout, during.fromSec)),
                    insists: id === "own",
                });

                if ("refused" in written) {
                    return [];
                }

                const values = { ...written.values, text, when: during };
                return [
                    {
                        id,
                        title: text,
                        reason: `Put "${text}" over the start. ${why}`,
                        ops: [written.op],
                        values,
                        during,
                    },
                ];
            }
        );
        const [first] = variants;

        if (!first) {
            return refuse("the face fills the picture at the start, so no text has room");
        }

        return {
            ops: first.ops,
            does: "",
            reason: first.reason,
            fromSec: first.during.fromSec,
            toSec: first.during.toSec,
            values: first.values,
            variants: variants.map(({ during: _during, ...variant }) => variant),
        };
    }
}

export const hookText = new HookText();
