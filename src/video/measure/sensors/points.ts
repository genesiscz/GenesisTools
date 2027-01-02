import type { Channel, Clock, Subject } from "@genesiscz/utils/video/measure/channel";
import { placeNoise } from "@genesiscz/utils/video/measure/steady";
import { readoutCommand } from "../name";
import { shotsOf } from "./face";
import { type FollowedLine, nativeReady, type PointsLine, senseNative } from "./native";
import type { Sensor } from "./types";

/** The face takes "name:x,y,s;name:x,y,s". */
const canBeSent = (name: string): boolean => name !== "" && !name.includes(";");

/** Three channels for each followed place, in the pixels of the movie. */
export function channelsOfPoints(
    followed: FollowedLine | null,
    lines: readonly PointsLine[]
): { clock: Clock; channels: Channel[] } {
    if (!followed || lines.length === 0) {
        throw new Error("the movie has no picture that could be read");
    }

    const clock: Clock = {
        kind: "frames",
        atSec: Float64Array.from(lines, ({ atSec }) => atSec),
        isRepeat: Uint8Array.from(lines, ({ repeat }) => (repeat ? 1 : 0)),
        shots: shotsOf(lines),
    };
    const channels = followed.names.flatMap((name, index): Channel[] => {
        const of: Subject = `thing:${name}`;
        const column = (at: 0 | 1 | 2) => Float64Array.from(lines, (line) => line.at[index]?.[at] ?? Number.NaN);
        const [x, y, match] = [column(0), column(1), column(2)];
        const noise = placeNoise(x, y);
        return [
            { name: "point.x", of, clock, values: x, noise },
            { name: "point.y", of, clock, values: y, noise },
            { name: "point.match", of, clock, values: match, noise: 0.01 },
        ];
    });
    return { clock, channels };
}

export const pointsSensor: Sensor = {
    id: "points",
    version: 1,
    key: ({ points, area }) =>
        [...points.map(({ name, x, y, atSec }) => `${name}:${x},${y},${atSec}`).sort(), area?.join(",") ?? ""].join(
            ";"
        ),
    guess: { workPerMinute: 120 },
    async ready({ movie, ask: { points } }) {
        if (points.length === 0) {
            return {
                ready: false,
                because: "nobody said what to follow",
                command: `${readoutCommand("follow")} "${movie}" --name ball --at 1.5 --x 640 --y 360`,
            };
        }

        const bad = points.find(({ name }) => !canBeSent(name));
        return bad
            ? {
                  ready: false,
                  because: `the name "${bad.name}" cannot be followed`,
                  command: "give it a name without ;",
              }
            : nativeReady();
    },
    async run({ movie, ask: { range, points, area }, maxLoad, signal, sense = senseNative }) {
        const follow = { points, area };
        const lines = await sense({ movie, pass: "points", range, follow, maxLoad, signal });
        return channelsOfPoints(lines.followed, lines.points);
    },
};
