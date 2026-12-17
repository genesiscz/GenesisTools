import { defineMeetingsMode } from "./catalog";
import { legacy } from "./legacy";

export const guarded = defineMeetingsMode({ extends: legacy, parts: { identity: "guarded", assign: "guarded" } });
