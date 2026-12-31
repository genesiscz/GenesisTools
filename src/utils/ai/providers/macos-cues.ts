import type { HeldCue, Strength } from "../cues/catalog";
import type { MarkedCues } from "../cues/types";
import { writeMarks } from "../cues/write";

/**
 * The embedded speech commands of macOS. Each one is undone after its words, because it holds for all that follows. Tried
 * with a Czech voice on 2026-12-31: "[[emph +]]" gives the same sound to the byte, so there is no stress.
 */
const RATE: Partial<Record<HeldCue, number>> = { slow: -45, fast: 60 };
const TIMES: Record<Strength, number> = { slightly: 0.5, plain: 1, very: 1.5 };
const signed = (value: number) => (value < 0 ? `-${-value}` : `+${value}`);

export const MACOS_CUES: MarkedCues = {
    by: "marks",
    can: ["pause", "slow", "fast"],
    write: (script) =>
        writeMarks(script, {
            pause: (seconds) => `[[slnc ${Math.round(seconds * 1000)}]]`,
            sound: () => "",
            stress: (words) => words,
            speech: (text, { pace }) => {
                const change = Math.round((RATE[pace?.cue ?? "calm"] ?? 0) * TIMES[pace?.strength ?? "plain"]);
                return change === 0 ? text : `[[rate ${signed(change)}]]${text}[[rate ${signed(-change)}]]`;
            },
        }),
};
