import { basisOf } from "../basis";
import { detector } from "../detector";
import { fitFall, flightsOf, speedForEarth } from "../flight";
import type { Draft } from "../reading";

/** The pull on a thing in free flight: 9.81 on the Earth and 1.62 on the Moon. */
export const fall = detector({
    id: "fall",
    title: "Free flight",
    version: 1,
    group: "thing",
    about: "thing",
    science: "free-fall",
    needs: {
        height: { read: "channel", name: "thing.height", fps: { no: 12, weak: 24 } },
        length: { read: "length" },
    },
    params: { leastFrames: 8, mostRestPercent: 5 },
    say: (own) =>
        `a parabola is laid through the heights of one flight by least squares; it needs ${own.leastFrames} frames and lies within ${own.mostRestPercent}% of the height`,
    read({ height, length }, _own, { of }) {
        const flights = flightsOf(height);
        const found = flights.map((flight, index): Draft => {
            const fit = fitFall(height, flight, length);
            const shared = {
                quantity: "acceleration",
                of,
                when: { ...flight, peakSec: (flight.fromSec + flight.toSec) / 2 },
                shape: { kind: "event" },
                against: null,
                basis: basisOf([height], flight),
                assumes: [
                    "nothing holds or pushes the thing in this time: somebody who bends the knees on the ground also rises and falls",
                    "the film plays at its real speed",
                    "the known length stands as far from the camera as the thing",
                    "the camera is held level",
                ],
            } as const;

            if ("refused" in fit) {
                return {
                    ...shared,
                    outcome: { state: "inconclusive", because: fit.refused },
                    say: `flight ${index + 1}`,
                };
            }

            return {
                ...shared,
                outcome: { state: "measured", value: fit.acceleration, error: fit.error },
                say: `flight ${index + 1} of ${flights.length}: ${(100 * fit.topMetres).toFixed(0)} cm high, ${fit.frames} frames, ${(1000 * fit.restMetres).toFixed(0)} mm off the curve; at ${speedForEarth(fit.acceleration).toFixed(2)} times this speed it would be 9.81`,
            };
        });
        return { found, windows: flights.length };
    },
});
