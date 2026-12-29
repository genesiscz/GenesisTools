import { textSizeMax } from "@genesiscz/utils/recording-editor/behind";
import { textLookSchema } from "@genesiscz/utils/recording-editor/text-look";
import { MOUTH_OF_FACE, mouthDuring } from "../audience/mouth";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { clamp, layoutAt, onCanvas } from "../layout";
import { defineParams, type ValuesOf } from "../params";
import { sec } from "./make";

const USUAL = "🤐";
/** Its picture against the face: wide enough for the lips, and the eyes stay free. */
const OF_THE_FACE = 0.62;
/** An emoji is a little wider than its letters are high. */
const WIDE = 1.2;
const SIZE_LEAST = 0.03;
const LOOK_ID = "mouth-sticker";
/** Nothing but the emoji covers the face. A word is short, so it is there at once. Only a text with a look follows a path. */
const LOOK = textLookSchema.parse({ come: { how: "pop", ms: 90 }, leave: { how: "fade", ms: 60 } });
const signsIn = (text: string) => [...new Intl.Segmenter().segment(text)].length;

const PARAMS = defineParams([
    { id: "sign", label: "Which emoji", kind: "text", maxChars: 8, default: null, main: true },
    {
        id: "size",
        label: "Size",
        kind: "number",
        min: 0.5,
        max: 2,
        step: 0.05,
        unit: "times",
        default: 1,
        main: true,
    },
    { id: "when", label: "When it shows", kind: "span", minSec: 0.05, maxSec: 60, default: null, main: true },
]);

const nobody = defineFact<null>({
    id: "asked-for",
    phrase: "a hidden word asks for it",
    none: "it only comes with a hidden word",
    find: () => [],
});

/**
 * An emoji on the mouth while a word is hidden. It stands on the finished picture and not on the stream, so each shape of the
 * clip gets its own, and it belongs to the hidden word: audience/plan.ts puts it in and takes it out with the word.
 */
export class MouthSticker extends ClipEffect<typeof PARAMS> {
    readonly id = "mouth-sticker";
    readonly title = "Sticker on the mouth";
    readonly about = "An emoji lies on his mouth while a word is hidden, and it goes with his head.";
    readonly group = "picture";
    readonly needsItsMoment = true;
    readonly hasOwnList = true;
    readonly worth = 0.5;
    readonly sameSec = 0.06;
    readonly limits = { perClip: 1000, apartSec: 0, notWith: [], overlap: true };
    readonly params = PARAMS;
    readonly when = nobody;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { facts, context }: Scene): Built | Refused {
        const during = own.when ?? { fromSec: moment.peakSec, toSec: moment.peakSec + 0.5 };
        const places = (mouthDuring(facts, during, 1) ?? []).flatMap(({ atSec, box }) => {
            const span = layoutAt(context.layout, atSec);
            const shown = onCanvas({ box, span, source: context.source, canvas: context.canvas });
            return shown ? [{ atSec, shown }] : [];
        });
        const [first] = places;

        if (!first) {
            return refuse("his mouth is not in the picture there");
        }

        const { width, height } = context.canvas;
        const face = (first.shown.width * width) / MOUTH_OF_FACE / Math.min(width, height);
        const text = own.sign ?? USUAL;
        const size = (face * OF_THE_FACE * own.size) / WIDE / signsIn(text);
        const track = places.map(({ atSec, shown }) => ({
            at: atSec,
            x: sec(shown.x + shown.width / 2),
            y: sec(shown.y + shown.height / 2),
        }));
        return {
            ops: [
                { op: "look", id: LOOK_ID, look: LOOK },
                {
                    op: "text",
                    from: sec(during.fromSec),
                    to: sec(during.toSec),
                    text,
                    look: LOOK_ID,
                    size: sec(clamp(size, SIZE_LEAST, textSizeMax({ text }))),
                    ...{ x: track[0].x, y: track[0].y },
                    ...(track.length > 1 ? { track } : {}),
                },
            ],
            does: "",
            reason: "Lies on his mouth while the word is hidden.",
            ...during,
        };
    }
}

export const mouthSticker = new MouthSticker();
