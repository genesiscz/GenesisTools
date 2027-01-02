import { expect, test } from "bun:test";
import type { Channel, ChannelName } from "./channel";
import { onlyVoiced } from "./voiced";

const channel = (name: ChannelName, values: readonly number[]): Channel => ({
    name,
    of: "sound",
    clock: { kind: "steps", fromSec: 0, stepSec: 0.02, count: values.length, windowSec: 0.064 },
    values: Float64Array.from(values),
    noise: 0,
});

test("a pitch counts where the finder is sure and the sound is loud", () => {
    const voiced = onlyVoiced({
        pitch: channel("voice.pitch", [120, 121, 380, 122, 410, Number.NaN]),
        sure: channel("voice.sure", [0.9, 0.7, 0.55, 0.9, 0.9, 0]),
        level: channel("sound.level", [-20, -25, -22, -24, -58, -60]),
    });
    expect(Array.from(voiced.values)).toEqual([120, 121, Number.NaN, 122, Number.NaN, Number.NaN]);
});

test("in a recording that is even all the time, only the sureness decides", () => {
    const voiced = onlyVoiced({
        pitch: channel("voice.pitch", [120, 121]),
        sure: channel("voice.sure", [0.9, 0.3]),
        level: channel("sound.level", [-20, -20]),
    });
    expect(Array.from(voiced.values)).toEqual([120, Number.NaN]);
});
