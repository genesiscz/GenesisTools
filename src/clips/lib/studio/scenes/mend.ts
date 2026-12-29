import { viewerFaults } from "./check";
import type { Clock } from "./clock";
import type { SceneValues } from "./data";

const HOLD: SceneValues["camera"] = { move: "hold", to: null, from: null, zoom: null, at: null };

/**
 * A scene that still breaks a rule after the last try of the writer, with as little changed as possible: a calm camera,
 * smaller actors, or no labels. What the actors do is never touched, because that is what the scene tells.
 */
export function mendScene(values: SceneValues, clock: Clock): SceneValues {
    let [best, faults] = [values, viewerFaults(values, clock).length];

    if (faults === 0) {
        return values;
    }

    const calm = values.camera.move === "enter" ? values.camera : HOLD;
    const small = values.actors.map((actor) => ({ ...actor, size: Math.max(0.15, actor.size * 0.75) }));

    for (const change of [
        { camera: calm },
        { actors: small },
        { labels: [] },
        { camera: calm, actors: small },
        { camera: calm, labels: [] },
        { camera: calm, actors: small, labels: [] },
    ]) {
        const next = { ...values, ...change };
        const left = viewerFaults(next, clock).length;

        if (left < faults) {
            [best, faults] = [next, left];
        }

        if (left === 0) {
            break;
        }
    }

    return best;
}
