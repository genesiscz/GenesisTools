import type { Channel, Subject } from "./channel";
import type { Missing } from "./detector";
import { inMetres, type Length } from "./length";
import { cameraMotion, type Path, placeNoise, steady } from "./steady";

/** A followed place under this share of a match is another thing by now. */
const LEAST_MATCH = 0.7;

/** The places of one followed patch, without those where it was lost. */
export function pathOf(channels: readonly Channel[], of: Subject): Path | null {
    const find = (name: Channel["name"]) => channels.find((entry) => entry.name === name && entry.of === of);
    const [x, y, match] = [find("point.x"), find("point.y"), find("point.match")];

    if (!x || !y) {
        return null;
    }

    const seen = (values: Float64Array) =>
        values.map((value, i) => (match && !(match.values[i] >= LEAST_MATCH) ? Number.NaN : value));
    const path = { clock: x.clock, x: seen(x.values), y: seen(y.values) };
    return { ...path, noise: placeNoise(path.x, path.y) };
}

/** How high a followed thing is in metres, with the movement of the camera taken out. */
export function heightOf(
    channels: readonly Channel[],
    { thing, still, length }: { thing: Subject; still: readonly Subject[]; length: Length }
): Channel | Missing {
    const path = pathOf(channels, thing);

    if (!path) {
        return { missing: "the thing was not followed yet" };
    }

    const camera = cameraMotion(still.flatMap((of) => pathOf(channels, of) ?? []));
    return "lost" in camera ? { missing: camera.lost } : inMetres(steady(path, camera), length, { of: thing });
}
