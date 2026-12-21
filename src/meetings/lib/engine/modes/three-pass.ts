import { automatic } from "./automatic";
import { defineMeetingsMode } from "./catalog";

// An agent judges the speakers here, so the voices keep the names of their sound and nothing asks about a whole voice.
export const threePass = defineMeetingsMode({
    extends: automatic,
    parts: { identity: "group-voice" },
    review: "blind-expert",
});
