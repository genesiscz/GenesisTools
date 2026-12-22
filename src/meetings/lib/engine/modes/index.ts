import type { MeetingsModeName } from "@genesiscz/utils/meetings/config";
import { automatic } from "./automatic";
import type { MeetingsMode } from "./catalog";
import { guarded } from "./guarded";
import { legacy } from "./legacy";
import { threePass } from "./three-pass";

export { defineMeetingsMode, substitute } from "./catalog";

// The saved names (`MEETINGS_MODES`) and this table must agree: a name without a mode, or a mode without a name, fails tsc.
export const modes = Object.freeze({
    legacy,
    guarded,
    automatic,
    "three-pass": threePass,
} satisfies Record<MeetingsModeName, MeetingsMode>);
export type ModeName = keyof typeof modes;

export function namedMode(name: ModeName) {
    if (!Object.hasOwn(modes, name)) {
        throw new Error("Unknown meeting mode");
    }
    return modes[name];
}
