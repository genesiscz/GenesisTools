import type { FrameFormat } from "@genesiscz/utils/recording-editor/formats";
import type { EditProject, EditTextNote } from "@genesiscz/utils/recording-editor/project";
import { cardBox } from "@genesiscz/utils/recording-editor/text-layout";
import type { TextLook } from "@genesiscz/utils/recording-editor/text-look";
import { playingsOf } from "../agent/clock";
import { textBox } from "../place-text";
import type { TextBand } from "./types";

/**
 * How high the notes stand. The captions and hooks of the clips are in their pictures already, and a note over them is not
 * to be read. All notes of a video stand at one height, because one that jumps from clip to clip looks like a mistake.
 */

const STEP = 0.02;
const ROOM = 0.012;
/** Captions follow each other in one place. So close in time and height they are one band. */
const SAME = { sec: 2, share: 0.05 };
const round = (value: number) => Math.round(value * 1000) / 1000;

/** Where texts stand in the picture of a clip and when, in seconds of the clip as it plays. */
export function textBands(edit: EditProject, { full }: FrameFormat): TextBand[] {
    const looks = new Map(Object.entries(edit.looks ?? {}));
    const bands: TextBand[] = [];

    // A text plays in the stretches of the finished clip that keep its seconds: cuts split it, and speed changes its length.
    const shown = (edit.texts ?? [])
        .flatMap((text) => {
            const box = textBox(text, { x: text.x, y: text.y }, full, looks);
            return playingsOf(edit, text.startUs / 1e6, text.endUs / 1e6).map(({ fromSec, toSec }) => ({
                fromSec: round(fromSec),
                toSec: round(toSec),
                ...{ left: round(box.x), right: round(box.x + box.width) },
                ...{ top: round(box.y), bottom: round(box.y + box.height) },
            }));
        })
        .sort((a, b) => a.fromSec - b.fromSec);

    for (const band of shown) {
        const last = bands.at(-1);
        const isSame =
            last &&
            band.fromSec - last.toSec < SAME.sec &&
            Math.abs(band.top - last.top) < SAME.share &&
            Math.abs(band.bottom - last.bottom) < SAME.share;

        if (last && isSame) {
            last.toSec = Math.max(last.toSec, band.toSec);
            last.left = Math.min(last.left, band.left);
            last.right = Math.max(last.right, band.right);
            last.top = Math.min(last.top, band.top);
            last.bottom = Math.max(last.bottom, band.bottom);
        } else {
            bands.push(band);
        }
    }

    return bands;
}

export interface PlacedNote {
    note: EditTextNote;
    look: TextLook;
    /** Where its part starts in the movie. */
    startUs: number;
    texts: readonly TextBand[];
}

/** The height for all of these notes that covers the fewest texts, and of these the one next to where the format wants it. */
export function noteHeight(notes: readonly PlacedNote[], { full, safe, noteAt }: FrameFormat): number {
    const boxes = notes.map(({ note, look, startUs, texts }) => {
        const box = cardBox({ ...note, look }, full);
        const y = note.y * full.height;
        const [fromSec, toSec] = [(note.startUs - startUs) / 1e6, (note.endUs - startUs) / 1e6];
        return {
            above: (y - box.top) / full.height + ROOM,
            below: (box.bottom - y) / full.height + ROOM,
            near: texts.filter(
                (text) =>
                    text.fromSec < toSec &&
                    text.toSec > fromSec &&
                    text.left < box.right / full.width &&
                    text.right > box.left / full.width
            ),
        };
    });
    const above = Math.max(0, ...boxes.map((box) => box.above));
    const below = Math.max(0, ...boxes.map((box) => box.below));
    const covered = (y: number) =>
        boxes.reduce(
            (sum, box) =>
                sum + box.near.filter((text) => text.top < y + box.below && text.bottom > y - box.above).length,
            0
        );
    const heights = Array.from({ length: Math.ceil(1 / STEP) }, (_, index) => index * STEP)
        .flatMap((far) => (far === 0 ? [noteAt.y] : [noteAt.y - far, noteAt.y + far]))
        .filter((y) => y === noteAt.y || (y - above >= safe.y && y + below <= safe.y + safe.height));
    let best = { y: noteAt.y, texts: covered(noteAt.y) };

    for (const y of heights) {
        const texts = covered(y);

        if (texts < best.texts) {
            best = { y: round(y), texts };
        }
    }

    return best.y;
}
