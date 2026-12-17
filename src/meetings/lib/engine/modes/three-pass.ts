import { automatic } from "./automatic";
import { defineMeetingsMode } from "./catalog";

export const threePass = defineMeetingsMode({ extends: automatic, parts: {}, review: "blind-expert" });
