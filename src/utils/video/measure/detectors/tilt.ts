import { detector } from "../detector";
import { unusualOf, windowsOf } from "./curves";

/**
 * Where the eyes are placed in a face changes with its lean and with what the file lost, in every picture of the lean alike,
 * so that the middle of many pictures does not take it out. With the noise beside it, this holds the largest miss, which was
 * 0.88 deg, on 6 faces in 6 conditions (the tune half of the set "heads", version 1 of the clue).
 */
const EYES_DEG = 0.85;

export const tilt = detector({
    id: "tilt",
    title: "Head tilt",
    version: 2,
    group: "face",
    about: "face",
    science: "tilt",
    needs: { tilt: { read: "channel", name: "face.tilt", fps: { no: 8, weak: 20 }, facePx: { no: 60, weak: 120 } } },
    params: { windowSec: 0.5, mostSpread: 6 },
    say: (own) =>
        `the tilt of the line between the eyes, its middle in each ${own.windowSec} s of one camera shot, when it stands further from the other windows than chance explains, and else the farthest one; a window whose values scatter by more than ${own.mostSpread} degrees is not read, because no head moves like that`,
    read({ tilt: read }, own, { of }) {
        const shots = read.clock.kind === "frames" ? read.clock.shots : [];
        const longest = [...shots].sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec)).slice(0, 1);
        return unusualOf(windowsOf(read, longest, own), {
            name: "tilt",
            channel: read,
            of,
            quantity: "tilt",
            error: read.noise,
            also: () => [{ from: "where the eyes are placed", size: EYES_DEG }],
            say: (_, difference) =>
                `the head leans ${Math.abs(difference).toFixed(1)} deg to the ${difference < 0 ? "left" : "right"} of its usual place in the picture`,
        });
    },
});
