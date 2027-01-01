import type { Moment } from "../find-score";
import { joinBeside } from "../signal-moments";

/**
 * Beside a chat the people decide. On four evenings with 59 clips of viewers the ten best of the chat hit 19 times of 40,
 * the ten best of the words 6 times, and both with full scores 18 times (the note 2026-12-28-Reader.md).
 */
const BESIDE_CHAT = { adds: 0.2, alone: 0.3 };
/** Without a chat, and always for what a reader chose: it has understood the words, and the others only count them. */
const IN_FULL = { adds: 1, alone: 1 };

export function joinWords({
    others,
    said,
    hasChat,
}: {
    others: readonly Moment[];
    said: readonly Moment[];
    hasChat: boolean;
}): Moment[] {
    const told = said.filter((moment) => moment.told);
    const counted = said.filter((moment) => !moment.told);
    return joinBeside(joinBeside(others, counted, hasChat ? BESIDE_CHAT : IN_FULL), told, IN_FULL);
}

interface HeatSpan {
    startSec: number;
    endSec: number;
    value: number;
}

/**
 * YouTube counts replays in a hundred parts of a video: two minutes each on a long evening. So the curve says that
 * something is there, and the words say where. A part without a word that stands out keeps its middle.
 */
export function joinReplayed(
    replayed: readonly Moment[],
    said: readonly Moment[],
    heat: readonly HeatSpan[]
): Moment[] {
    const left = [...replayed];
    const joined = said.map((moment) => {
        const span = heat.find(({ startSec, endSec }) => moment.peakSec >= startSec && moment.peakSec < endSec);
        const index = span ? left.findIndex(({ peakSec }) => peakSec >= span.startSec && peakSec < span.endSec) : -1;

        if (index < 0) {
            return moment;
        }

        const [own] = left.splice(index, 1);
        return {
            ...moment,
            score: Math.round((moment.score + own.score) * 10) / 10,
            reasons: [...moment.reasons, ...own.reasons],
            why: [...moment.why, ...own.why],
        };
    });
    return [...joined, ...left].sort((a, b) => b.score - a.score);
}
