import { CHANNELS, type SensorId } from "@genesiscz/utils/video/measure/channel";
import type { Detector, Need } from "@genesiscz/utils/video/measure/detector";

function sensorsOfNeed(need: Need): SensorId[] {
    switch (need.read) {
        case "channel":
            return [CHANNELS[need.name].sensor, ...(need.facePx ? (["face"] as const) : [])];
        // A word and a turn belong together: without the turns no word has a speaker.
        case "words":
            return ["words", "turns"];
        case "turns":
            return ["turns"];
        case "length":
            return [];
    }
}

export const needFaces = (detectors: readonly Detector[]): boolean =>
    detectors.some(({ needs }) => Object.values(needs).some((need) => need.read === "channel" && need.facePx));

/** The passes that these detectors need, each one once. */
export function sensorsFor(detectors: readonly Detector[]): SensorId[] {
    const needed = detectors.flatMap((detector) => [
        ...Object.values(detector.needs).flatMap(sensorsOfNeed),
        ...(detector.about === "speaker" ? (["turns"] as const) : []),
    ]);
    return [...new Set(needed)];
}
