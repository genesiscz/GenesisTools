import type { Box } from "../facts";
import { foldText, readsAs } from "../screen-words";
import type { PictureTrack } from "./picture-track";

/** A line that stood on the screen, from its first reading to its last. */
export interface ScreenLine {
    text: string;
    /** Every way in which it was read, `text` first: the first reading can be the misread one. */
    texts: string[];
    box: Box;
    fromSec: number;
    toSec: number;
    readings: number;
}

/** Key frames come every ten seconds, so a line that is missing in one of them may still stand there. */
const GONE_AFTER_SEC = 25;
const known = new WeakMap<PictureTrack, ScreenLine[]>();

const isSamePlace = (a: Box, b: Box) =>
    Math.abs(a.x - b.x) < 0.08 && Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 0.04;

/** The large words of the picture, each line once. */
export function screenLines(picture: PictureTrack): ScreenLine[] {
    const saved = known.get(picture);

    if (saved) {
        return saved;
    }

    const lines: ScreenLine[] = [];
    let open: ScreenLine[] = [];

    for (const { atSec, words } of picture.frames) {
        if (!words) {
            continue;
        }

        open = open.filter((line) => atSec - line.toSec <= GONE_AFTER_SEC);

        for (const { text, box } of words) {
            const same = open.find(
                (line) =>
                    isSamePlace(line.box, box) && (foldText(line.text) === foldText(text) || readsAs(text, line.text))
            );

            if (same) {
                same.toSec = atSec;
                same.readings++;

                if (!same.texts.includes(text)) {
                    same.texts.push(text);
                }
            } else {
                const line = { text, texts: [text], box, fromSec: atSec, toSec: atSec, readings: 1 };
                lines.push(line);
                open.push(line);
            }
        }
    }

    known.set(picture, lines);
    return lines;
}

/** Whether anybody read the words of the screen at all. */
export const hasWords = (picture: PictureTrack) => picture.frames.some((frame) => frame.words !== undefined);
