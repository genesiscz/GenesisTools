import type { Place } from "../place";
import { InCell } from "./cell";
import { InAir, InCloud, InDrop } from "./inside";
import { Kitchen } from "./kitchen";
import { Mountains } from "./mountains";
import { Sea } from "./sea";
import { Sky } from "./sky";
import { Space } from "./space";
import { Street } from "./street";
import { Underground } from "./underground";

export const PLACE_IDS = [
    "sea",
    "sky",
    "mountains",
    "underground",
    "space",
    "street",
    "kitchen",
    "in-drop",
    "in-cloud",
    "in-cell",
    "in-air",
] as const;
export type PlaceId = (typeof PLACE_IDS)[number];

/** Every place by its name. A new one is a file with a class, a name above and a line here. */
export const PLACES: Readonly<Record<PlaceId, Place>> = {
    sea: new Sea(),
    sky: new Sky(),
    mountains: new Mountains(),
    underground: new Underground(),
    space: new Space(),
    street: new Street(),
    kitchen: new Kitchen(),
    "in-drop": new InDrop(),
    "in-cloud": new InCloud(),
    "in-cell": new InCell(),
    "in-air": new InAir(),
};
