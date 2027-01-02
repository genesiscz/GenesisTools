import { percentile } from "@genesiscz/utils/math";
import type { Channel } from "./channel";

/**
 * A pitch finder also answers for breath, hiss and noise, and there it says something high. Against electrodes at the
 * larynx of 20 people (set "larynx" of the proof), such values were 15% of a clean recording and 30% of a noisy one, and
 * they moved the middle of the pitch by 8%.
 */
export const VOICED = { quietPercentile: 0.1, loudPercentile: 0.9, lineShare: 0.4, leastSure: 0.6 } as const;

export const sayVoiced = (own: typeof VOICED): string =>
    `a pitch counts where the finder is sure of it (${own.leastSure} of 1) and the sound is over a line ${Math.round(100 * own.lineShare)}% of the way from the quiet of this recording to its loud parts`;

/** The pitch without the values that no voice made. All three channels have the same clock. */
export function onlyVoiced(
    { pitch, sure, level }: { pitch: Channel; sure: Channel; level: Channel },
    own: typeof VOICED = VOICED
): Channel {
    const heard = Array.from(level.values).filter((db) => !Number.isNaN(db));
    const quiet = percentile(heard, own.quietPercentile) ?? 0;
    const loud = percentile(heard, own.loudPercentile) ?? 0;
    const line = quiet + own.lineShare * (loud - quiet);
    return {
        ...pitch,
        values: pitch.values.map((hz, i) =>
            sure.values[i] >= own.leastSure && level.values[i] >= line ? hz : Number.NaN
        ),
    };
}
