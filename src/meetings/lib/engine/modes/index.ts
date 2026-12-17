import { automatic } from "./automatic";
import { guarded } from "./guarded";
import { legacy } from "./legacy";
import { threePass } from "./three-pass";

export { defineMeetingsMode, substitute } from "./catalog";

export const modes = Object.freeze({ legacy, guarded, automatic, "three-pass": threePass });
export type ModeName = keyof typeof modes;

export function namedMode(name: ModeName) {
    if (!Object.hasOwn(modes, name)) {
        throw new Error("Unknown meeting mode");
    }
    return modes[name];
}
