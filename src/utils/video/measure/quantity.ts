interface Quantity {
    label: string;
    unit: string;
    digits: number;
    /** How a distance from the usual is said: in percent, or in this unit, because 20% more dBFS or degrees means nothing. */
    by: "%" | (string & {});
}

/** Closed on purpose. A pulse, a pupil in mm or an emotion has no row, so nothing can save one. The lie meter is no reading: it is made from readings and has a shape of its own (meter/lean.ts). */
export const QUANTITIES = {
    level: { label: "Level", unit: "dBFS", digits: 0, by: "dB" },
    pitch: { label: "Pitch", unit: "Hz", digits: 0, by: "%" },
    pause: { label: "Pause", unit: "s", digits: 2, by: "%" },
    gap: { label: "Gap before speaking", unit: "s", digits: 2, by: "s" },
    pace: { label: "Speech rate", unit: "words/min", digits: 0, by: "%" },
    repeats: { label: "Same words again", unit: "times", digits: 0, by: "times" },
    memory: { label: "Does not remember", unit: "times", digits: 0, by: "times" },
    tilt: { label: "Head tilt", unit: "deg", digits: 1, by: "deg" },
    lids: { label: "Open eye", unit: "height/width", digits: 2, by: "%" },
    blink: { label: "Blink", unit: "s", digits: 2, by: "%" },
    mouth: { label: "Mouth", unit: "height/width", digits: 2, by: "%" },
    likeness: { label: "Sounds like", unit: "0..1", digits: 2, by: "0..1" },
    position: { label: "Height", unit: "m", digits: 2, by: "m" },
    acceleration: { label: "Acceleration", unit: "m/s2", digits: 2, by: "%" },
} as const satisfies Record<string, Quantity>;

export type QuantityId = keyof typeof QUANTITIES;

export const QUANTITY_IDS = Object.keys(QUANTITIES) as [QuantityId, ...QuantityId[]];
