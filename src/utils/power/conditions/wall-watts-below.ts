import { definePowerCondition } from "../define";
import { numberFrom } from "./values";

export const wallWattsBelow = definePowerCondition("wallWattsBelow", {
    reads: "battery",
    word: "wall-below",
    label: "The wall gives under",
    value: numberFrom(0, 1000, "W"),
    holds: (watts, now) => (now.flow.wallWatts === null ? null : now.flow.wallWatts < watts),
    says: (watts, now) => `the wall gives ${now.flow.wallWatts} W (under ${watts} W)`,
    rule: (watts) => `the wall gives under ${watts} W`,
});
