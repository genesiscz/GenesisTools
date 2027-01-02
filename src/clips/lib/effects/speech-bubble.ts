import { burnedCaptions } from "../burned-captions";
import { groupWords, usualSize } from "../caption-cards";
import { withoutViewers } from "../caption-text";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type Moment, type Scene } from "../conditions";
import { clamp } from "../layout";
import { defineParams, type LineValue, type ValuesOf } from "../params";
import { type TextOp, textBox, textRoom } from "../place-text";
import { SAFE_ZONE } from "../safe-zone";
import { sec } from "./make";
import { headOnCanvas, wordsOf } from "./words-of";

const MIN_WORDS = 6;
/** A bubble that shows for a few words only is no speech bubble. */
const MIN_PLACED = 0.7;
/** A bubble that moves by less than this stays where it was, so that it does not tremble. */
const STILL = 0.05;

const PARAMS = defineParams([
    {
        id: "size",
        label: "Size",
        kind: "number",
        min: 0.03,
        max: 0.09,
        step: 0.002,
        unit: "percent",
        default: 0.05,
        main: true,
        part: "size",
    },
    {
        id: "side",
        label: "Where the bubble stands",
        kind: "choice",
        options: [
            { id: "auto", title: "Where there is room" },
            { id: "below", title: "Below the chin" },
            { id: "above", title: "Above the head" },
        ],
        default: "auto",
        main: true,
    },
    {
        id: "words",
        label: "Words at a time",
        kind: "number",
        min: 1,
        max: 8,
        step: 1,
        unit: "count",
        default: 4,
    },
    { id: "lines", label: "The words", kind: "lines", maxChars: 80, default: null },
]);
type Look = ValuesOf<typeof PARAMS>;

/** Whether a person wrote this stretch anew. */
const writtenAt = (lines: readonly LineValue[] | null, fromSec: number, toSec: number) =>
    lines?.find((line) => (fromSec + toSec) / 2 >= line.fromSec && (fromSec + toSec) / 2 < line.toSec);

const spoken = defineFact<null>({
    id: "one-speaker",
    phrase: "somebody speaks, his face shows, and the source has no captions of its own",
    none: ({ facts }) =>
        burnedCaptions(facts).length > 0
            ? "the source shows captions of its own"
            : `fewer than ${MIN_WORDS} words are said`,
    find({ facts }) {
        const words = wordsOf(facts);
        const [first] = words;
        return first && words.length >= MIN_WORDS && burnedCaptions(facts).length === 0
            ? [
                  {
                      fromSec: first.fromSec,
                      toSec: Math.max(words.at(-1)?.toSec ?? 0, first.fromSec + 0.1),
                      peakSec: first.fromSec,
                      score: 1,
                      sure: words.some((word) => word.estimated) ? 0.5 : 1,
                      say: "the words come from his mouth",
                      data: null,
                  },
              ]
            : [];
    },
});

/** Captions of another kind: a clip has one of the two. Captions are the usual ones, so this one comes without them. */
export class SpeechBubble extends ClipEffect<typeof PARAMS> {
    readonly id = "speech-bubble";
    readonly title = "Speech bubble";
    readonly about = "The words leave the mouth and follow the head. One speaker: who else speaks is not known.";
    readonly group = "words";
    readonly worth = 0.5;
    readonly needs = ["words", "face"] as const;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["acting-captions"] };
    readonly params = PARAMS;
    readonly when = spoken;

    build(_moment: Moment, own: Look, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const words = withoutViewers(
            wordsOf(facts).map((word) => ({ ...word, text: word.text.trim(), z: 0 })),
            context
        );
        const groups = groupWords(words, usualSize(own.words)).map((group, index, all) => {
            const from = group[0].fromSec;
            const end = group.at(-1)?.toSec ?? from;
            const next = all[index + 1]?.[0].fromSec ?? facts.durationSec;
            const to = Math.min(facts.durationSec, next - end < 0.5 ? next : end + 0.3);
            const written = writtenAt(own.lines, from, end);
            return { from, end, to, text: written ? written.text : group.map((word) => word.text).join(" ") };
        });
        const room = textRoom({ facts, context, headTop: 0 });
        let last: { x: number; y: number } | null = null;
        const ops = groups.flatMap(({ from, end, to, text }): TextOp[] => {
            const head = text ? headOnCanvas(facts, context, (from + end) / 2) : null;

            if (!head) {
                return [];
            }

            const during = { fromSec: from, toSec: to };
            const found = bubbleAt({ text, during, head, own, room, scene, last });

            if (!found) {
                return [];
            }

            last = { x: found.x ?? 0.5, y: found.y ?? 0.5 };
            return [found];
        });
        const wanted = groups.filter(({ text }) => text).length;

        if (ops.length === 0 || ops.length < wanted * MIN_PLACED) {
            return refuse("his face is too rarely in the picture, or too large for a bubble beside it");
        }

        return {
            ops: [...(context.editorCaptions ? [{ op: "captions", show: false } as const] : []), ...ops],
            does: `Speech bubbles at the mouth for ${ops.length} of ${wanted} groups of words`,
            note: words.some((word) => word.estimated)
                ? "The word times are estimated, so check them with the voice."
                : undefined,
            quality: ops.length / wanted,
            values: { lines: groups.map(({ from, to, text }) => ({ fromSec: from, toSec: to, text })) },
        };
    }
}

interface BubbleWish {
    text: string;
    during: { fromSec: number; toSec: number };
    head: { x: number; y: number; width: number; height: number };
    own: Look;
    room: ReturnType<typeof textRoom>;
    scene: Scene;
    /** Where the bubble before this one stands. */
    last: { x: number; y: number } | null;
}

/** Under the chin, where the tail points up at the mouth; above the head when there is no room. */
function bubbleAt({ text, during, head, own, room, scene, last }: BubbleWish): TextOp | undefined {
    const zone = scene.context.safeZone ?? SAFE_ZONE;
    const opOf = (shown: string): TextOp => ({
        op: "text",
        from: sec(during.fromSec),
        to: sec(Math.max(during.toSec, during.fromSec + 0.12)),
        text: shown,
        size: own.size,
        // A look never breaks a word: it makes the text smaller.
        look: "plate",
        animate: { kind: "fade", ms: 100 },
        block: { width: 0.56, align: "center" },
    });
    const sides = [
        { side: "below", op: opOf(`▲\n${text}`), ys: [0.08, 0.1, 0.12, 0.15].map((d) => head.y + head.height + d) },
        { side: "above", op: opOf(`${text}\n▼`), ys: [0.12, 0.15, 0.18].map((d) => head.y - d) },
    ].filter(({ side }) => own.side === "auto" || own.side === side);

    for (const { op, ys } of sides) {
        // Under the mouth, but never so far to the side that the bubble leaves the free part of the picture.
        const half = textBox(op, { x: 0, y: 0 }).width / 2 + 0.005;
        const x = clamp(head.x + head.width / 2, zone.x + half, zone.x + zone.width - half);
        const place = room.place(
            op,
            ys.map((y) => ({ x: sec(x), y: sec(y) })),
            during
        );

        if (place) {
            const isStill = last && Math.abs(last.x - place.x) < STILL && Math.abs(last.y - place.y) < STILL;
            return { ...op, ...(isStill && room.free(op, last, during) ? last : place) };
        }
    }

    return undefined;
}

export const speechBubble = new SpeechBubble();
