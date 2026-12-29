import type { FrameNumbers } from "./picture-track";
import { minutesOf, stretchesWhere } from "./screen-state";
import { ClipSignal, type SignalInput, type SignalSpan } from "./types";

/** "nnys.live/vote", "kick.com/streamer-a/clips": an address, where a browser writes it. */
const ADDRESS = /\b(?:[a-z0-9-]+\.)+(?:com|tv|live|cz|sk|net|org|gg|io|eu|pl|de)\s*\//i;
const ADDRESS_BELOW = 0.12;
/** "4:27 / 1:13:03": the clock of a player. */
const PLAYER = /\b\d{1,2}(?::\d{2}){1,2}\s*\/\s*\d{1,2}(?::\d{2}){1,2}\b/;
/** The names of the tabs stand side by side in the first line of the picture. No game writes four things there. */
const TAB_LINE = 0.03;
const LEAST_TABS = 4;
/** Whether a browser or a player fills the picture; null when nobody read the words of this frame. */
export function showsBrowser({ words }: Pick<FrameNumbers, "words">): boolean | null {
    if (!words) {
        return null;
    }

    const tabs = words.filter(({ box }) => box.y < TAB_LINE).length;
    return (
        tabs >= LEAST_TABS ||
        words.some(({ text, box }) => PLAYER.test(text) || (box.y < ADDRESS_BELOW && ADDRESS.test(text)))
    );
}

/**
 * He watches something: a state of many minutes and no moment. Somebody who screams then is in the film for the most
 * part, so the voices ask for it, and a layout can show what he watches instead of the game.
 */
export class WatchingSignal extends ClipSignal {
    readonly id = "watching";
    readonly title = "He watches something";
    readonly group = "game";
    readonly reason = "game";
    readonly needs = ["screen"] as const;
    readonly words = {
        noun: "stretch in which he watches something",
        phrase: "he watches a film, clips or another stream",
        none: "he watches nothing",
    };

    measure({ picture }: SignalInput): SignalSpan[] {
        return (picture ? stretchesWhere(picture, (frame) => showsBrowser(frame) === true) : []).map((stretch) => ({
            ...stretch,
            peakSec: stretch.fromSec,
            score: 1,
            sure: 0.8,
            say: `he watches something for ${minutesOf(stretch)}`,
        }));
    }
}
