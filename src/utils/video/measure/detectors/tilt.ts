import { detector } from "../detector";
import { unusualOf, windowsOf } from "./curves";

export const tilt = detector({
    id: "tilt",
    title: "Head tilt",
    version: 1,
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
            say: (_, difference) =>
                `the head leans ${Math.abs(difference).toFixed(1)} deg to the ${difference < 0 ? "left" : "right"} of its usual place in the picture`,
        });
    },
});
